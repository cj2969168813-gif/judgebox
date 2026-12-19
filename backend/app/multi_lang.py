"""多语言沙箱执行器。

在现有 Python-only 沙箱基础上，扩展支持 C++、Java、JavaScript (Node.js)。
每种语言使用独立的 Docker 镜像，共享相同的安全加固策略：
  - --network none          无网络
  - --read-only + tmpfs     只读根文件系统 + 可写 /tmp
  - --user 65534:65534      nobody 身份运行
  - --cap-drop ALL          移除全部 Linux capabilities
  - --security-opt no-new-privileges  禁止 setuid 提权
  - --memory/--cpus/--pids-limit      资源上限

编译型语言（C++、Java）分两步执行：先编译，再运行。
解释型语言（Python、JavaScript）直接运行。
所有用例数据通过 stdin 传入，输出走 stdout，不在容器文件系统落盘。
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import time
from pathlib import Path
from typing import Any

from . import config
from .sandbox import (
    CASE_OUTPUT_LIMIT,
    MAX_OUTPUT_BYTES,
    CaseResult,
    RunResult,
    SandboxError,
    _decode,
    force_remove_container,
    new_container_name,
    run_bounded,
)

# ---------------------------------------------------------------------------
# 语言配置
# ---------------------------------------------------------------------------

LANG_CONFIG: dict[str, dict[str, Any]] = {
    "python": {
        "image": "python:3.12-slim",
        "ext": ".py",
        "run_cmd": ["python", "-I", "{box}/main.py"],
    },
    "cpp": {
        "image": "gcc:14",
        "ext": ".cpp",
        "compile_cmd": [
            "g++", "-O2", "-std=c++17",
            "-o", "/tmp/main", "{box}/main.cpp",
        ],
        "run_cmd": ["/tmp/main"],
    },
    "java": {
        "image": "eclipse-temurin:21-jdk-alpine",
        "ext": ".java",
        "compile_cmd": ["javac", "-d", "/tmp", "{box}/Main.java"],
        "run_cmd": ["java", "-cp", "/tmp", "Main"],
    },
    "javascript": {
        "image": "node:22-slim",
        "ext": ".js",
        "run_cmd": ["node", "{box}/main.js"],
    },
}

# 容器内挂载点（与 sandbox.py 保持一致）
_BOX = "/box"


def get_lang_config(lang: str) -> dict[str, Any]:
    """返回指定语言的配置字典。

    Args:
        lang: 语言标识符，如 "python"、"cpp"、"java"、"javascript"。

    Returns:
        该语言的完整配置字典。

    Raises:
        ValueError: 当 lang 不在 LANG_CONFIG 中时抛出，附带可用语言列表。
    """
    if lang not in LANG_CONFIG:
        supported = ", ".join(sorted(LANG_CONFIG))
        raise ValueError(
            f"不支持的语言 '{lang}'。当前支持：{supported}"
        )
    return LANG_CONFIG[lang]


# ---------------------------------------------------------------------------
# Docker 命令构建
# ---------------------------------------------------------------------------

def _docker_base_args(workdir: Path, image: str, *,
                      memory: str | None = None,
                      read_write: bool = False,
                      name: str | None = None) -> list[str]:
    """构造 docker run 的公共安全参数（不含镜像名和容器内命令）。"""
    mem = memory or config.SANDBOX_MEMORY
    mount_mode = "rw" if read_write else "ro"
    args = ["docker", "run", "--rm", "-i"]
    if name:
        args += ["--name", name]
    return args + [
        "--network", "none",
        "--read-only",
        "--tmpfs", "/tmp:rw,size=16m,exec,mode=1777",
        "--user", "65534:65534",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--memory", mem,
        "--memory-swap", mem,
        "--pids-limit", config.SANDBOX_PIDS,
        "--cpus", config.SANDBOX_CPUS,
        "-v", f"{workdir.resolve()}:{_BOX}:{mount_mode}",
        "-w", "/tmp",
        image,
    ]


def _expand_cmd(template: list[str], box_path: str) -> list[str]:
    """将命令模板中的 {box} 占位符替换为实际容器内路径。"""
    return [part.replace("{box}", box_path) for part in template]


def build_docker_cmd(
    lang: str,
    workdir: Path,
    box_path: str = _BOX,
    extra_args: list[str] | None = None,
    memory: str | None = None,
) -> list[list[str]]:
    """构建完整的 docker run 命令列表。

    对于编译型语言返回 [compile_cmd, run_cmd]；
    对于解释型语言返回 [run_cmd]。

    Args:
        lang:       语言标识符。
        workdir:    宿主机上源码所在目录（会被只读挂载到容器 /box）。
        box_path:   容器内挂载路径，默认 /box。
        extra_args: 额外追加到每条 docker run 命令的参数（插在镜像名之前）。

    Returns:
        命令列表，每个元素是一条可直接传给 subprocess.run 的 argv 列表。

    Raises:
        ValueError: 语言不受支持时抛出。
    """
    cfg = get_lang_config(lang)
    base = _docker_base_args(workdir, cfg["image"], memory=memory)

    if extra_args:
        # extra_args 插入到镜像名之前（base[-1] 是镜像名）
        base = base[:-1] + extra_args + base[-1:]

    commands: list[list[str]] = []

    if "compile_cmd" in cfg:
        compile_argv = list(base) + _expand_cmd(cfg["compile_cmd"], box_path)
        commands.append(compile_argv)

    run_argv = list(base) + _expand_cmd(cfg["run_cmd"], box_path)
    commands.append(run_argv)

    return commands


# ---------------------------------------------------------------------------
# 异步多语言提交执行
# ---------------------------------------------------------------------------

async def run_multi_lang_submission(
    source: str,
    lang: str,
    cases: list[dict[str, Any]],
    workdir: Path,
    timeout: float | None = None,
    case_timeout: float | None = None,
    memory_limit: str | None = None,
) -> RunResult:
    """在 Docker 沙箱中执行多语言提交并逐用例判定。

    流程：
      1. 将源码写入 workdir 下对应文件名的文件。
      2. 若为编译型语言，先执行编译步骤；编译失败直接返回 CE。
      3. 对每个用例，通过 stdin 传入输入数据，捕获 stdout 并与期望比对。
      4. 汇总各用例结果，返回整体判定。

    Args:
        source:  学生提交的源代码文本。
        lang:    语言标识符（python / cpp / java / javascript）。
        cases:   用例列表，每项包含 case_id、stdin、expected。
        workdir: 宿主机工作目录，用于存放源码文件并挂载进容器。
        timeout: 总超时秒数，缺省使用 config.SANDBOX_TOTAL_TIMEOUT。

    Returns:
        RunResult，包含整体 verdict、各用例详情及耗时统计。
    """
    cfg = get_lang_config(lang)
    total_timeout = timeout or config.SANDBOX_TOTAL_TIMEOUT
    case_limit = float(case_timeout) if case_timeout else config.CASE_TIMEOUT
    mem_limit = memory_limit or config.SANDBOX_MEMORY

    # --- 准备源码文件 ---
    workdir.mkdir(parents=True, exist_ok=True)

    # Java 要求文件名与类名一致（Main.java）
    if lang == "java":
        src_filename = "Main.java"
    else:
        src_filename = f"main{cfg['ext']}"

    src_path = workdir / src_filename
    src_path.write_text(source, encoding="utf-8")
    # 容器以 nobody(65534) 运行：宿主机临时目录默认 0700 时容器读不到源码。
    try:
        os.chmod(workdir, 0o755)
        os.chmod(src_path, 0o644)
    except OSError:
        pass

    t_start = time.time()
    is_compiled = "compile_cmd" in cfg
    compile_error = ""

    # 编译型语言把产物写到宿主临时目录的 build/ 下（编译容器对 workdir 挂 rw，
    # 之后的运行容器只读挂载），这样所有用例共用一次编译结果，并能在编译失败时判定 CE。
    def artifact_cmd(template: list[str]) -> list[str]:
        return [part.replace("/tmp", f"{_BOX}/build") for part in template]

    if is_compiled:
        build_dir = workdir / "build"
        build_dir.mkdir(parents=True, exist_ok=True)
        try:
            # 编译容器以 nobody 身份把产物写入挂载的 build/，需要可写。
            os.chmod(build_dir, 0o777)
        except OSError:
            pass
        compile_name = new_container_name("compile")
        compile_argv = _docker_base_args(
            workdir, cfg["image"], memory=mem_limit, read_write=True, name=compile_name
        ) + _expand_cmd(artifact_cmd(cfg["compile_cmd"]), _BOX)
        compile_budget = min(total_timeout, max(10.0, float(config.SANDBOX_TOTAL_TIMEOUT) * 0.5))
        try:
            rc, out_text, err_text, c_timed_out, c_overflow = await asyncio.to_thread(
                run_bounded, compile_argv, None, compile_budget, MAX_OUTPUT_BYTES
            )
        except (subprocess.SubprocessError, OSError) as e:
            return RunResult(
                verdict="CE", cases=[],
                compile_error=f"编译环境异常：{e}",
                total_ms=int((time.time() - t_start) * 1000),
            )
        finally:
            await asyncio.to_thread(force_remove_container, compile_name)
        if c_timed_out:
            return RunResult(
                verdict="CE", cases=[],
                compile_error=f"编译超时（超过 {int(compile_budget)} 秒）",
                total_ms=int((time.time() - t_start) * 1000),
            )
        if c_overflow:
            return RunResult(
                verdict="CE", cases=[],
                compile_error="编译输出超过限制，已终止编译",
                total_ms=int((time.time() - t_start) * 1000),
            )
        if rc != 0:
            text = ((err_text or "") + "\n" + (out_text or "")).strip()
            if len(text) > 4000:
                text = text[:4000] + "\n…（编译输出过长，已截断）"
            compile_error = text or "编译失败（编译器未返回错误信息）"
            return RunResult(
                verdict="CE", cases=[], compile_error=compile_error,
                total_ms=int((time.time() - t_start) * 1000),
            )

    run_parts = artifact_cmd(cfg["run_cmd"]) if is_compiled else cfg["run_cmd"]
    run_shell_cmd = " ".join(_expand_cmd(run_parts, _BOX))

    # --- 逐用例执行 ---
    results: list[CaseResult] = []

    for case in cases:
        remaining = total_timeout - (time.time() - t_start)
        if remaining <= 0:
            results.append(CaseResult(
                case_id=case["case_id"],
                verdict="TLE",
                time_ms=0,
                stdin=case.get("stdin", ""),
                expected=case.get("expected", ""),
                actual="",
                stderr="总时间预算耗尽",
            ))
            continue

        outer_timeout = min(remaining, case_limit + 5.0)
        case_name = new_container_name("run")
        base = _docker_base_args(workdir, cfg["image"], memory=mem_limit, name=case_name)
        # 容器内用 timeout 精确限制单个用例的运行时间，并用纳秒时钟统计纯运行耗时
        wrapper = (
            "t0=$(date +%s%N); "
            f"timeout -k 1 {case_limit:g} {run_shell_cmd}; rc=$?; "
            "t1=$(date +%s%N); "
            "echo \"@@JUDGEBOX_TIME@@$(( (t1 - t0) / 1000000 ))\" >&2; "
            "exit $rc"
        )
        exec_cmd = base + ["sh", "-c", wrapper]

        try:
            rc, out_text, err_text, c_timed_out, c_overflow = await asyncio.to_thread(
                run_bounded,
                exec_cmd,
                case.get("stdin", ""),
                outer_timeout,
                MAX_OUTPUT_BYTES,
            )
        except (subprocess.SubprocessError, OSError) as e:
            results.append(CaseResult(
                case_id=case["case_id"],
                verdict="RE",
                time_ms=0,
                stdin=case.get("stdin", ""),
                expected=case.get("expected", ""),
                actual="",
                stderr=f"运行时异常：{e}",
            ))
            continue
        finally:
            await asyncio.to_thread(force_remove_container, case_name)

        if c_timed_out:
            results.append(CaseResult(
                case_id=case["case_id"],
                verdict="TLE",
                time_ms=int(outer_timeout * 1000),
                stdin=case.get("stdin", ""),
                expected=case.get("expected", ""),
                actual="",
                stderr="用例超时",
            ))
            continue
        if c_overflow:
            results.append(CaseResult(
                case_id=case["case_id"],
                verdict="RE",
                time_ms=0,
                stdin=case.get("stdin", ""),
                expected=case.get("expected", ""),
                actual="",
                stderr="程序输出超过限制，运行已终止",
            ))
            continue

        # 从 stderr 中提取容器内实测耗时并去掉内部标记
        run_ms = 0
        kept_lines = []
        time_marker = "@@JUDGEBOX_TIME@@"
        for line in (err_text or "").splitlines():
            if line.startswith(time_marker):
                try:
                    run_ms = int(line[len(time_marker):].strip())
                except ValueError:
                    run_ms = 0
            else:
                kept_lines.append(line)
        stderr_text = "\n".join(kept_lines).strip()
        actual = (out_text or "").rstrip("\n")
        if len(actual) > CASE_OUTPUT_LIMIT:
            actual = actual[:CASE_OUTPUT_LIMIT] + "\n…（输出过长，已截断）"
        low_err = stderr_text.lower()

        # 判定：timeout 超时返回 124；被 SIGKILL(137) 且已跑满限时视为超时，否则按内存超限处理
        if rc == 124 or (rc == 137 and run_ms >= case_limit * 1000 - 50):
            verdict = "TLE"
            stderr_text = stderr_text or "运行超时"
        elif rc != 0:
            if "out of memory" in low_err or "oom" in low_err or rc == 137:
                verdict = "MLE"
            else:
                verdict = "RE"
        elif actual.strip() == case.get("expected", "").strip():
            verdict = "AC"
        else:
            verdict = "WA"

        results.append(CaseResult(
            case_id=case["case_id"],
            verdict=verdict,
            time_ms=run_ms,
            stdin=case.get("stdin", ""),
            expected=case.get("expected", ""),
            actual=actual,
            stderr=stderr_text[:2000],
        ))

    total_ms = int((time.time() - t_start) * 1000)

    # --- 汇总整体 verdict ---
    overall = "AC"
    for priority in ("TLE", "MLE", "RE", "WA"):
        if any(c.verdict == priority for c in results):
            overall = priority
            break

    return RunResult(
        verdict=overall,
        cases=results,
        total_ms=total_ms,
        compile_error=compile_error,
    )
