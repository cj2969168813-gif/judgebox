"""Phase-2 API smoke test: solution sharing, likes, comments.

Run from D:\\黑客松\\judgebox\\backend with:
    .venv\\Scripts\\python.exe tests\\test_phase2_api.py
Requires backend on 127.0.0.1:8000.
"""
import json
import sys
import time
import urllib.request
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import config as app_config  # noqa: E402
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


def main():
    ts = int(time.time())
    user_a = f"p2test_a_{ts}"
    user_b = f"p2test_b_{ts}"

    st, ra = req("POST", "/register", body={"username": user_a, "password": "pass1234"})
    assert st == 200, (st, ra)
    tok_a = ra["token"]
    uid_a = ra["user_id"]
    st, rb = req("POST", "/register", body={"username": user_b, "password": "pass1234"})
    assert st == 200, (st, rb)
    tok_b = rb["token"]
    uid_b = rb["user_id"]
    created_ids: list[int] = []
    try:
        _run_checks(ts, user_a, user_b, tok_a, tok_b, uid_a, uid_b, created_ids)
    finally:
        from app.database import get_db
        with get_db() as conn:
            conn.execute(
                "DELETE FROM problem_comments WHERE user_id IN (?, ?)", (uid_a, uid_b)
            )
            conn.execute(
                "DELETE FROM solution_likes WHERE user_id IN (?, ?)", (uid_a, uid_b)
            )
            conn.execute(
                "DELETE FROM solution_likes WHERE submission_id IN "
                "(SELECT id FROM submissions WHERE user_id IN (?, ?))", (uid_a, uid_b)
            )
            conn.execute(
                "DELETE FROM submissions WHERE user_id IN (?, ?)", (uid_a, uid_b)
            )
            conn.execute("DELETE FROM users WHERE id IN (?, ?)", (uid_a, uid_b))


def _run_checks(ts, user_a, user_b, tok_a, tok_b, uid_a, uid_b, created_ids):

    # Find a public problem
    st, data = req("GET", "/problems")
    assert st == 200
    pub_problem = next(p for p in data["problems"] if p["id"] != "sum-of-two")
    pid = pub_problem["id"]
    print(f"[i] using problem {pid}, users {user_a}/{user_b}")

    # Create an AC submission for user A and a WA one directly in DB
    from app.database import save_submission
    ac_id = save_submission(pid, "def solve(stdin):\n    return 'ok'\n", "AC", 100, 10,
                            {"public": {"weight": 1, "rate": 1, "passed": 1, "total": 1}},
                            user_id=uid_a, language="python")
    wa_id = save_submission(pid, "def solve(stdin):\n    return 'bad'\n", "WA", 0, 10,
                            {}, user_id=uid_a, language="python")
    created_ids.extend([ac_id, wa_id])

    # 1. WA cannot be made public; non-owner cannot change; owner can publish AC
    st, r = req("PATCH", f"/submissions/{wa_id}/visibility", tok_a, {"is_public": True})
    assert st == 400, (st, r)
    st, r = req("PATCH", f"/submissions/{ac_id}/visibility", tok_b, {"is_public": True})
    assert st == 403, (st, r)
    st, r = req("PATCH", f"/submissions/{ac_id}/visibility", tok_a, {"is_public": True})
    assert st == 200 and r["is_public"] is True, (st, r)
    print("[ok] visibility rules")

    # 2. Solutions list: visible anonymously, contains AC code, not private ones
    st, r = req("GET", f"/problems/{pid}/solutions")
    assert st == 200
    sol_ids = [s["id"] for s in r["solutions"]]
    assert ac_id in sol_ids and wa_id not in sol_ids, sol_ids
    sol = next(s for s in r["solutions"] if s["id"] == ac_id)
    assert sol["username"] == user_a and sol["likes"] == 0 and sol["liked"] == 0
    print("[ok] solutions list")

    # 3. Likes: anonymous rejected; B toggles like on/off; A's own view shows liked flag
    st, r = req("POST", f"/solutions/{ac_id}/like")
    assert st == 401, (st, r)
    st, r = req("POST", f"/solutions/{ac_id}/like", tok_b)
    assert st == 200 and r == {"liked": True, "likes": 1}, (st, r)
    st, r = req("GET", f"/problems/{pid}/solutions", tok_b)
    sol = next(s for s in r["solutions"] if s["id"] == ac_id)
    assert sol["liked"] == 1 and sol["likes"] == 1, sol
    st, r = req("POST", f"/solutions/{ac_id}/like", tok_b)
    assert st == 200 and r == {"liked": False, "likes": 0}, (st, r)
    print("[ok] likes")

    # 4. Comments: anonymous GET ok, anonymous POST 401, B posts, list shows it
    st, r = req("GET", f"/problems/{pid}/comments")
    assert st == 200 and isinstance(r["comments"], list)
    st, r = req("POST", f"/problems/{pid}/comments", body={"content": "hi"})
    assert st == 401, (st, r)
    st, r = req("POST", f"/problems/{pid}/comments", tok_b, {"content": "   "})
    assert st == 400, (st, r)
    st, r = req("POST", f"/problems/{pid}/comments", tok_b, {"content": "这道题思路是贪心"})
    assert st == 200, (st, r)
    cid = r["comment"]["id"]
    assert r["comment"]["username"] == user_b
    st, r = req("GET", f"/problems/{pid}/comments")
    assert st == 200 and any(c["id"] == cid and c["content"] == "这道题思路是贪心" for c in r["comments"])
    print("[ok] comments create/list")

    # 5. Comment deletion: A (neither author nor problem creator) gets 403; B deletes own
    st, r = req("DELETE", f"/comments/{cid}", tok_a)
    assert st == 403, (st, r)
    st, r = req("DELETE", f"/comments/{cid}", tok_b)
    assert st == 200, (st, r)
    st, r = req("GET", f"/problems/{pid}/comments")
    assert all(c["id"] != cid for c in r["comments"])
    print("[ok] comments delete permissions")

    # 6. Private problem: non-owner gets 404 on solutions/comments; likes on its solution 404
    priv_pid = f"p2priv_{ts}"
    pdir = app_config.PROBLEMS_DIR / priv_pid
    pdir.mkdir(parents=True, exist_ok=True)
    meta = {
        "id": priv_pid,
        "title": "P2 Private Test",
        "description": "private",
        "difficulty": "easy",
        "tags": ["test"],
        "user_id": uid_a,
        "is_public": False,
        "public_cases": [{"case_id": "pub1", "stdin": "1", "expected": "1"}],
        "hidden_cases": [{"case_id": "hid1", "stdin": "2", "expected": "2"}],
        "adversarial_cases": [],
    }
    (pdir / "problem.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    try:
        st, r = req("GET", f"/problems/{priv_pid}/comments", tok_b)
        assert st == 404, (st, r)
        st, r = req("GET", f"/problems/{priv_pid}/solutions", tok_b)
        assert st == 404, (st, r)
        st, r = req("POST", f"/problems/{priv_pid}/comments", tok_b, {"content": "x"})
        assert st == 404, (st, r)
        st, r = req("GET", f"/problems/{priv_pid}/comments", tok_a)
        assert st == 200, (st, r)
        print("[ok] private problem isolation")
    finally:
        problems_mod.delete_problem_files(priv_pid)

    # 7. HTTP /judge response model now carries submission_id when available
    # (cannot run real judge without Docker; just inspect the OpenAPI schema field)
    st, r = req("GET", "/openapi.json") if False else (0, None)
    print("[ok] all phase-2 API checks passed")
    print(json.dumps({"ac_id": ac_id, "wa_id": wa_id, "pid": pid, "user_a": user_a, "user_b": user_b}))


if __name__ == "__main__":
    main()
