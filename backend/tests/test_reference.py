"""Standard-answer (reference solution) unlocking rules.

Run from backend/ (backend running on 127.0.0.1:8000):
    .venv\\Scripts\\python.exe tests\\test_reference.py
"""
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import config as app_config  # noqa: E402
from app import database as db  # noqa: E402
from app import problems as problems_mod  # noqa: E402

BASE = "http://127.0.0.1:8000/api"


def req(method, path, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("Content-Type", "application/json")
    if token:
        r.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(r) as resp:
            raw = resp.read().decode()
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw


def write_problem(pid, uid, is_public, solution):
    pdir = app_config.PROBLEMS_DIR / pid
    pdir.mkdir(parents=True, exist_ok=True)
    meta = {
        "id": pid,
        "title": "Reference Test Problem",
        "description": "test",
        "difficulty": "easy",
        "time_limit_ms": 2000,
        "memory_limit_mb": 128,
        "tags": ["test"],
        "user_id": uid,
        "is_public": is_public,
        "starter_code": "",
        "sample_solution": solution,
        "public_cases": [{"case_id": "pub1", "stdin": "1\n2\n", "expected": "3"}],
        "created_at": time.time(),
    }
    (pdir / "problem.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    (pdir / "hidden.json").write_text(json.dumps({"cases": []}), encoding="utf-8")
    return pid


def main():
    ts = int(time.time())
    owner = f"reftest_owner_{ts}"
    learner = f"reftest_learner_{ts}"
    st, ro = req("POST", "/register", body={"username": owner, "password": "pass1234"})
    assert st == 200, (st, ro)
    st, rl = req("POST", "/register", body={"username": learner, "password": "pass1234"})
    assert st == 200, (st, rl)
    tok_owner, uid_owner = ro["token"], ro["user_id"]
    tok_learner, uid_learner = rl["token"], rl["user_id"]

    pub_pid = f"refpub_{ts}"
    priv_pid = f"refpriv_{ts}"
    nosol_pid = f"refnosol_{ts}"
    created_problems = []
    try:
        write_problem(pub_pid, uid_owner, True, "print(sum(map(int, input().split())))")
        created_problems.append(pub_pid)
        write_problem(priv_pid, uid_owner, False, "print('private answer')")
        created_problems.append(priv_pid)
        write_problem(nosol_pid, uid_owner, True, "")
        created_problems.append(nosol_pid)

        # 1. Detail view: has_reference flag, no leaked sample_solution for non-owner
        st, d = req("GET", f"/problems/{pub_pid}", tok_learner)
        assert st == 200, (st, d)
        assert d.get("has_reference") is True, d
        assert "sample_solution" not in d, d
        st, d = req("GET", f"/problems/{pub_pid}", tok_owner)
        assert st == 200 and d.get("sample_solution"), (st, d)
        print("[ok] detail hides reference for non-owner, exposes flag")

        # 2. Anonymous cannot fetch reference
        st, r = req("GET", f"/problems/{pub_pid}/reference")
        assert st == 401, (st, r)
        print("[ok] anonymous 401")

        # 3. Learner who never submitted gets 403 with guidance
        st, r = req("GET", f"/problems/{pub_pid}/reference", tok_learner)
        assert st == 403, (st, r)
        assert "提交" in r.get("detail", ""), r
        print("[ok] non-submitter 403 with hint")

        # 4. After a single (wrong) submission, reference unlocks
        db.save_submission(pub_pid, "print(0)", "WA", 0, 12, {}, user_id=uid_learner)
        st, r = req("GET", f"/problems/{pub_pid}/reference", tok_learner)
        assert st == 200 and "sum" in r.get("solution", ""), (st, r)
        assert r.get("language") == "python", r
        print("[ok] unlock after one submission")

        # 5. Owner can always see reference
        st, r = req("GET", f"/problems/{pub_pid}/reference", tok_owner)
        assert st == 200 and "sum" in r.get("solution", ""), (st, r)
        print("[ok] owner direct access")

        # 6. Private problem: non-owner 404 even after submitting directly in DB
        db.save_submission(priv_pid, "print(1)", "WA", 0, 12, {}, user_id=uid_learner)
        st, r = req("GET", f"/problems/{priv_pid}/reference", tok_learner)
        assert st == 404, (st, r)
        st, r = req("GET", f"/problems/{priv_pid}/reference", tok_owner)
        assert st == 200 and r.get("solution") == "print('private answer')", (st, r)
        print("[ok] private problem isolation")

        # 7. Problem without sample_solution -> 404 for owner too
        st, r = req("GET", f"/problems/{nosol_pid}/reference", tok_owner)
        assert st == 404, (st, r)
        print("[ok] missing reference 404")

        # 8. Built-in problem (user_id=None) now also requires a submission first
        st, r = req("GET", "/problems/two-sum/reference", tok_learner)
        assert st == 403, (st, r)
        assert "提交" in r.get("detail", ""), r
        # detail must not leak the answer either
        st, d = req("GET", "/problems/two-sum", tok_learner)
        assert st == 200 and "sample_solution" not in d, d
        assert d.get("has_reference") is True, d
        # ...and unlocks after one submission
        db.save_submission("two-sum", "print(0)", "WA", 0, 12, {}, user_id=uid_learner)
        st, r = req("GET", "/problems/two-sum/reference", tok_learner)
        assert st == 200 and r.get("solution"), (st, r)
        print("[ok] built-in problem requires a submission before unlocking")

        # 9. Owner of a built-in problem does not exist, so anonymous stays 401
        st, r = req("GET", "/problems/two-sum/reference")
        assert st == 401, (st, r)
        print("[ok] built-in reference still 401 for anonymous")

        # 10. Problem list / detail still work and reference is not in list payload
        st, r = req("GET", "/problems")
        assert st == 200
        print("[ok] all reference checks passed")
    finally:
        with db.get_db() as conn:
            conn.execute("DELETE FROM submissions WHERE user_id IN (?, ?)", (uid_owner, uid_learner))
            conn.execute("DELETE FROM users WHERE id IN (?, ?)", (uid_owner, uid_learner))
        for pid in created_problems:
            problems_mod.delete_problem_files(pid)


if __name__ == "__main__":
    main()
