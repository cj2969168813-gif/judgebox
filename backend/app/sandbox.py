"""Docker 沙箱执行器。

安全边界（每一层都可解释，答辩时能对应到国标/OWASP 的条目）：
  1. --network none        容器内无网卡，学生代码无法外连、无法回传数据
  2. --read-only + tmpfs   根文件系统只读，唯一可写区是 16MB 的 /tmp，且 exec 受限
  3. --user 65534:65534    以 nobody 运行，即使逃逸也拿不到宿主机属主权限
  4. --cap-drop ALL        去掉全部 capability（含 chown/mknod/raw socket）
  5. --security-opt no-new-privileges  setuid 二进制无法提权
  6. --memory/--pids/--cpus  资源上限，防 fork 炸弹与内存炸弹
  7. 用例级 + 容器级双重超时  外层 kill 兜底，防止死循环拖垮评测队列

判题不依赖容器内任何第三方库：用例数据通过 stdin 传入，输出走 stdout。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import config

# 容器内固定路径，避免中文路径/空格在 docker run 里被二次转义
BOX = "/box"
MAIN = f"{BOX}/main.py"


class SandboxError(RuntimeError):
    """沙箱基础设施异常（Docker 不可用等），与"学生代码错误"必须区分开。"""


@dataclass
class CaseResult:
    case_id: str
    verdict: str            # AC / WA / RE / TLE / MLE
    time_ms: int
    stdin: str
    expected: str
    actual: str
    stderr: str = ""


@dataclass
class RunResult:
    verdict: str            # AC / WA / RE / TLE / MLE / CE
    cases: list[CaseResult] = field(default_factory=list)
    stderr: str = ""
    compile_error: str = ""
    total_ms: int = 0
    stdout: str = ""

    @property
    def passed(self) -> int:
        return sum(1 for c in self.cases if c.verdict == "AC")


_docker_cache: dict[str, Any] = {"available": None, "checked_at": 0.0}
_DOCKER_CACHE_TTL = 30.0  # seconds

# 单次容器/子进程的 stdout+stderr 合计上限，避免学生代码疯狂输出撑爆后端内存。
MAX_OUTPUT_BYTES = 512 * 1024
# 单个用例返回给前端/入库的实际输出展示上限（字符）。
CASE_OUTPUT_LIMIT = 20_000


def run_bounded(
    cmd: list[str],
    input_text: str | None,
    timeout: float,
    max_output_bytes: int = MAX_OUTPUT_BYTES,
) -> tuple[int, str, str, bool, bool]:
    """运行子进程并限制输出体积与总时长。

    返回 (returncode, stdout, stderr, timed_out, output_overflow)。
    当输出超过 max_output_bytes 时会终止子进程，防止无界内存占用。
    """
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE if input_text is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    out_buf = bytearray()
    err_buf = bytearray()
    lock = threading.Lock()
    overflow = threading.Event()

    def _reader(stream, buf: bytearray) -> None:
        try:
            while True:
                chunk = stream.read(8192)
                if not chunk:
                    break
                with lock:
                    if len(buf) + len(chunk) > max_output_bytes:
                        overflow.set()
                        return
                    buf.extend(chunk)
        except (ValueError, OSError):
            return

    def _writer(data: str) -> None:
        try:
            if proc.stdin is not None:
                proc.stdin.write(data.encode("utf-8", errors="replace"))
                proc.stdin.close()
        except (BrokenPipeError, ValueError, OSError):
            try:
                proc.stdin.close()
            except Exception:
                pass

    t_out = threading.Thread(target=_reader, args=(proc.stdout, out_buf), daemon=True)
    t_err = threading.Thread(target=_reader, args=(proc.stderr, err_buf), daemon=True)
    t_out.start()
    t_err.start()
    t_in = None
    if input_text is not None:
        t_in = threading.Thread(target=_writer, args=(input_text,), daemon=True)
        t_in.start()

    timed_out = False
    deadline = time.monotonic() + max(0.1, float(timeout))
    while proc.poll() is None:
        if overflow.is_set():
            break
        if time.monotonic() >= deadline:
            timed_out = True
            break
        time.sleep(0.02)
    if proc.poll() is None:
        try:
            proc.kill()
        except OSError:
            pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    t_out.join(timeout=2)
    t_err.join(timeout=2)
    if t_in is not None:
        t_in.join(timeout=1)
    try:
        if proc.stdin is not None:
            proc.stdin.close()
    except Exception:
        pass
    for stream in (proc.stdout, proc.stderr):
        try:
            stream.close()
        except Exception:
            pass
    rc = proc.returncode if proc.returncode is not None else -9
    stdout = out_buf.decode("utf-8", errors="replace")
    stderr = err_buf.decode("utf-8", errors="replace")
    return rc, stdout, stderr, timed_out, overflow.is_set()


def docker_available() -> bool:
    now = time.time()
    if _docker_cache["available"] is not None and (now - _docker_cache["checked_at"]) < _DOCKER_CACHE_TTL:
        return _docker_cache["available"]
    if not shutil.which("docker"):
        _docker_cache.update(available=False, checked_at=now)
        return False
    try:
        p = subprocess.run(["docker", "info", "--format", "{{.ServerVersion}}"],
                           capture_output=True, text=True, timeout=5)
        result = p.returncode == 0
    except (subprocess.SubprocessError, OSError):
        result = False
    _docker_cache.update(available=result, checked_at=now)
    return result


def _decode(raw: bytes) -> str:
    return raw.decode("utf-8", errors="replace")


# ---- 容器命名与强制清理 ----
# 所有由本应用拉起的沙箱容器都使用 judgebox- 前缀命名：
#   - run_bounded 超时 kill 的是宿主机上的 docker CLI 进程，容器本身可能仍在运行；
#   - 因此执行结束后（无论成功、超时还是异常）都按名字 docker rm -f 兜底；
#   - 后端启动时再清理一次历史遗留容器（上次进程被强杀等情况）。
CONTAINER_PREFIX = "judgebox-"


def new_container_name(kind: str = "box") -> str:
    return f"{CONTAINER_PREFIX}{kind}-{uuid.uuid4().hex[:12]}"


def force_remove_container(name: str) -> None:
    """强制删除指定名字的容器；容器已随 --rm 自动删除时静默忽略错误。"""
    try:
        subprocess.run(
            ["docker", "rm", "-f", name],
            capture_output=True,
            timeout=15,
        )
    except (subprocess.SubprocessError, OSError):
        pass


def cleanup_stale_containers() -> int:
    """清理历史遗留的 judgebox- 前缀容器（进程被强杀导致未收尾）。"""
    if not shutil.which("docker"):
        return 0
    try:
        p = subprocess.run(
            ["docker", "ps", "-aq", "--filter", f"name={CONTAINER_PREFIX}"],
            capture_output=True, text=True, timeout=15,
        )
    except (subprocess.SubprocessError, OSError):
        return 0
    ids = [x for x in p.stdout.split() if x]
    if p.returncode != 0 or not ids:
        return 0
    try:
        subprocess.run(["docker", "rm", "-f", *ids], capture_output=True, timeout=60)
    except (subprocess.SubprocessError, OSError):
        return 0
    return len(ids)


def compile_check(source: str, workdir: Path) -> str:
    """语法检查用宿主的 compile()，秒级返回，不占用容器。返回错误信息，空串表示通过。"""
    try:
        compile(source, "main.py", "exec")
        return ""
    except SyntaxError as e:
        line = e.lineno or 0
        return f"第 {line} 行语法错误：{e.msg}"
    except (ValueError, RecursionError, MemoryError, OverflowError) as e:
        return f"代码无法编译：{e}"


def run_submission(source: str, cases: list[dict[str, Any]],
                   workdir: Path, timeout: float | None = None,
                   case_timeout: float | None = None,
                   memory_limit: str | None = None) -> RunResult:
    """把学生代码和用例一起塞进容器，逐个用例进程内调用 solve()。

    设计取舍：所有用例在**同一个容器**里跑（省掉每用例一次的容器启动开销，
    冷启动约 0.4s，5 个用例就省 2s），每个用例在容器内部单独计时有独立超时，
    外层再用容器总超时兜底。
    """
    workdir.mkdir(parents=True, exist_ok=True)
    (workdir / "main.py").write_text(source, encoding="utf-8")
    case_limit = float(case_timeout) if case_timeout else config.CASE_TIMEOUT
    mem_limit = memory_limit or config.SANDBOX_MEMORY

    # 容器内的运行器：支持两种模式
    # 模式A: 代码定义了 solve(stdin) 函数 → 调用它获取返回值
    # 模式B: 标准 input()/print() 写法 → 重定向 stdin/stdout 执行整个脚本
    runner = f'''
import sys, json, time, io, traceback, signal, types
sys.path.insert(0, "{BOX}")
CASES = json.loads(sys.stdin.read())

# 先读取源码文本，用于模式B的逐用例重新执行
with open("{MAIN}", "r", encoding="utf-8") as f:
    SOURCE_CODE = f.read()

class CaseTimeout(Exception):
    pass

def _alarm(signum, frame):
    raise CaseTimeout()

signal.signal(signal.SIGALRM, _alarm)

# 用 AST 判断源码是否在顶层定义了 solve()。
# 不先 import 执行整个模块：stdin 模式下模块级代码会读取空 stdin 并抛异常
#（例如 int(input()) / int(sys.stdin.readline())），之前会被误判成 LOAD_FAIL RE。
import ast
def _defines_solve(src):
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return False
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "solve":
            return True
    return False

has_solve = _defines_solve(SOURCE_CODE)
mod = None
if has_solve:
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location("sub", "{MAIN}")
        mod = importlib.util.module_from_spec(spec)
        # 导入时阻止模块级代码读取真实 stdin
        old_stdin = sys.stdin
        sys.stdin = io.StringIO("")
        try:
            spec.loader.exec_module(mod)
        except EOFError:
            pass  # 模块级 input() 导致的提前退出，不影响 solve 模式
        finally:
            sys.stdin = old_stdin
    except Exception:
        traceback.print_exc()
        print("@@JUDGEBOX_LOAD_FAIL@@")
        sys.exit(3)

MODE = "solve" if has_solve else "stdio"

class _CapIO(io.StringIO):
    LIMIT = {CASE_OUTPUT_LIMIT}
    def write(self, s):
        s = str(s)
        remaining = self.LIMIT - self.tell()
        if remaining <= 0:
            return len(s)
        super().write(s[:remaining])
        return len(s)

out = []
for case in CASES:
    cap = _CapIO()
    t0 = time.time()
    verdict, err, actual = "AC", "", ""
    try:
        signal.setitimer(signal.ITIMER_REAL, {case_limit})

        if MODE == "solve":
            # 模式A: 调用 solve(stdin)
            old_stdout = sys.stdout
            sys.stdout = cap
            ret = mod.solve(case["stdin"])
            sys.stdout = old_stdout
            if ret is None:
                ret = ""
            actual = str(ret)[:{CASE_OUTPUT_LIMIT}]
        else:
            # 模式B: 重定向 stdin/stdout，重新执行整个脚本
            fake_stdin = io.StringIO(case["stdin"])
            old_stdin, old_stdout = sys.stdin, sys.stdout
            sys.stdin = fake_stdin
            sys.stdout = cap
            # 每次创建新的命名空间执行，避免状态残留
            ns = {{"__name__": "__main__", "__builtins__": __builtins__}}
            exec(compile(SOURCE_CODE, "{MAIN}", "exec"), ns)
            sys.stdin, sys.stdout = old_stdin, old_stdout
            actual = cap.getvalue()

        signal.setitimer(signal.ITIMER_REAL, 0)
        verdict = "AC" if actual.strip() == case["expected"].strip() else "WA"
    except CaseTimeout:
        verdict, actual, err = "TLE", "", "用例超时"
    except MemoryError:
        verdict, actual, err = "MLE", "", "内存超限"
    except Exception:
        verdict, actual, err = "RE", "", traceback.format_exc(limit=3)
    finally:
        sys.stdin = sys.__stdin__
        sys.stdout = sys.__stdout__
    if verdict in ("TLE", "RE", "MLE") and not actual:
        actual = cap.getvalue()
    out.append({{
        "case_id": case["case_id"], "verdict": verdict,
        "time_ms": int((time.time() - t0) * 1000),
        "actual": actual, "stderr": err,
    }})

print("@@JUDGEBOX_RESULT@@" + json.dumps(out, ensure_ascii=False))
'''
    (workdir / "runner.py").write_text(runner, encoding="utf-8")

    payload = json.dumps([
        {"case_id": c["case_id"], "stdin": c["stdin"], "expected": c["expected"]}
        for c in cases
    ])
    # 用例数据走 stdin，不落盘：隐藏用例的期望输出不会出现在容器文件系统里
    total = timeout or config.SANDBOX_TOTAL_TIMEOUT
    container_name = new_container_name("py")
    cmd = [
        "docker", "run", "--rm", "-i", "--name", container_name,
        "--network", "none",
        "--read-only",
        "--tmpfs", "/tmp:rw,size=16m,exec,mode=1777",
        "--user", "65534:65534",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--memory", mem_limit,
        "--memory-swap", mem_limit,
        "--pids-limit", config.SANDBOX_PIDS,
        "--cpus", config.SANDBOX_CPUS,
        "-v", f"{workdir.resolve()}:{BOX}:ro",
        "-w", "/tmp",
        config.SANDBOX_IMAGE,
        "python", "-I", f"{BOX}/runner.py",
    ]
    t0 = time.time()
    try:
        rc, stdout, stderr, timed_out, overflow = run_bounded(
            cmd, payload, timeout=total, max_output_bytes=MAX_OUTPUT_BYTES
        )
    except (subprocess.SubprocessError, OSError) as e:
        raise SandboxError(f"沙箱启动失败：{e}") from e
    finally:
        # 超时/异常后 docker CLI 已被 kill，但容器可能仍在运行，必须按名字强制删除。
        force_remove_container(container_name)
    elapsed = int((time.time() - t0) * 1000)
    if timed_out:
        return RunResult(verdict="TLE", cases=[], stderr="整个评测超出时间预算，容器已终止",
                         total_ms=elapsed)
    if overflow:
        return RunResult(verdict="RE", cases=[], stderr="程序输出超过限制，运行已终止",
                         total_ms=elapsed)

    if "@@JUDGEBOX_LOAD_FAIL@@" in stdout:
        return RunResult(verdict="RE", stderr=_decode(stderr.encode()), total_ms=elapsed,
                         stdout=stdout)
    marker = "@@JUDGEBOX_RESULT@@"
    if marker not in stdout:
        low = stderr.lower()
        hint = ""
        if "memory" in low or "out of memory" in low:
            return RunResult(verdict="MLE", stderr=stderr, total_ms=elapsed)
        if "signal: killed" in low or "137" in stderr:
            return RunResult(verdict="MLE", stderr=stderr, total_ms=elapsed)
        if "no such image" in low:
            raise SandboxError(f"镜像 {config.SANDBOX_IMAGE} 不存在")
        return RunResult(verdict="RE", stderr=stderr[:2000] + hint, total_ms=elapsed,
                         stdout=stdout[:2000])

    tail = stdout.split(marker, 1)[1].strip()
    try:
        raw_cases = json.loads(tail)
    except json.JSONDecodeError:
        return RunResult(verdict="RE", stderr="评测器输出解析失败", total_ms=elapsed)

    results = []
    by_id = {c["case_id"]: c for c in cases}
    for rc in raw_cases:
        spec = by_id.get(rc["case_id"], {})
        results.append(CaseResult(
            case_id=rc["case_id"], verdict=rc["verdict"], time_ms=rc["time_ms"],
            stdin=spec.get("stdin", ""), expected=spec.get("expected", ""),
            actual=rc.get("actual", ""), stderr=rc.get("stderr", ""),
        ))

    if any(c.case_id == "" for c in results):
        pass
    overall = "AC"
    for v in ("TLE", "MLE", "RE", "WA"):
        if any(c.verdict == v for c in results):
            overall = v
            break
    return RunResult(verdict=overall, cases=results, stderr=stderr[:2000], total_ms=elapsed)
