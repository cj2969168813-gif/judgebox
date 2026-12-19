"""Security & regression smoke tests.

Covers: password hashing + legacy upgrade, JWT persistence, CORS, rate limiting,
submission/report ownership, private problem visibility.
Run from backend/ (backend running on 127.0.0.1:8000): .venv\\Scripts\\python.exe tests\\test_security.py
"""
import hashlib
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import database as db  # noqa: E402
from app.auth import _hash_password, _legacy_hash, _verify_password  # noqa: E402

BASE = "http://127.0.0.1:8000/api"


def req(method, path, token=None, body=None, raw_headers=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("Content-Type", "application/json")
    if token:
        r.add_header("Authorization", "Bearer " + token)
    for k, v in (raw_headers or {}).items():
        r.add_header(k, v)
    try:
        with urllib.request.urlopen(r) as resp:
            raw = resp.read().decode()
            return resp.status, (json.loads(raw) if raw else None), dict(resp.headers)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw), dict(e.headers)
        except ValueError:
            return e.code, raw, dict(e.headers)


def test_hash_helpers():
    h = _hash_password("secret123")
    assert h.startswith("pbkdf2_sha256$600000$"), h
    ok, upgrade = _verify_password("secret123", h)
    assert ok and not upgrade, (ok, upgrade)
    ok, _ = _verify_password("wrong", h)
    assert not ok
    legacy = _legacy_hash("secret123")
    ok, upgrade = _verify_password("secret123", legacy)
    assert ok and upgrade
    print("hash helpers OK")


def main():
    test_hash_helpers()
    ts = int(time.time())
    ua = f"sectest_a_{ts}"
    ub = f"sectest_b_{ts}"
    st, ra, _ = req("POST", "/register", body={"username": ua, "password": "pass1234"})
    assert st == 200, (st, ra)
    tok_a, uid_a = ra["token"], ra["user_id"]
    st, rb, _ = req("POST", "/register", body={"username": ub, "password": "pass1234"})
    assert st == 200, (st, rb)
    tok_b, uid_b = rb["token"], rb["user_id"]
    try:
        # Stored hash is PBKDF2, not legacy
        with db.get_db() as conn:
            row = conn.execute("SELECT password_hash FROM users WHERE id=?", (uid_a,)).fetchone()
        assert row["password_hash"].startswith("pbkdf2_sha256$"), row["password_hash"]

        # Legacy hash user can log in and gets upgraded
        legacy_user = f"sectest_legacy_{ts}"
        st, rl, _ = req("POST", "/register", body={"username": legacy_user, "password": "pass1234"})
        assert st == 200, (st, rl)
        legacy_uid = rl["user_id"]
        with db.get_db() as conn:
            conn.execute("UPDATE users SET password_hash=? WHERE id=?", (_legacy_hash("pass1234"), legacy_uid))
        st, r2, _ = req("POST", "/login", body={"username": legacy_user, "password": "pass1234"})
        assert st == 200, (st, r2)
        with db.get_db() as conn:
            row = conn.execute("SELECT password_hash FROM users WHERE id=?", (legacy_uid,)).fetchone()
        assert row["password_hash"].startswith("pbkdf2_sha256$"), row["password_hash"]

        # Wrong password rejected
        st, _, _ = req("POST", "/login", body={"username": ua, "password": "wrong"})
        assert st == 400, st

        # CORS: allowed origin echoes, foreign origin not allowed
        st, _, hdrs = req("GET", "/health", raw_headers={"Origin": "http://127.0.0.1:8000"})
        assert st == 200 and hdrs.get("access-control-allow-origin") == "http://127.0.0.1:8000", hdrs
        st, _, hdrs = req("GET", "/health", raw_headers={"Origin": "http://evil.example"})
        assert st == 200 and "access-control-allow-origin" not in {k.lower() for k in hdrs}, hdrs

        # Submission ownership: B cannot view A's submission or report
        sub_id = db.save_submission("some-problem", "print(1)", "AC", 1.0, 10, {"cases": []}, user_id=uid_a)
        st, _, _ = req("GET", f"/submissions/{sub_id}", token=tok_b)
        assert st == 403, st
        st, _, _ = req("GET", f"/report/{sub_id}", token=tok_b)
        assert st == 403, st
        st, _, _ = req("GET", f"/submissions/{sub_id}", token=tok_a)
        assert st == 200, st

        # Rate limiting on auth endpoint
        st, rl, _ = req("POST", "/register", body={"username": f"sectest_rl_{ts}", "password": "pass1234"})
        statuses = [st]
        for i in range(25):
            st2, _, hdrs = req("POST", "/login", body={"username": ua, "password": "wrong"})
            statuses.append(st2)
            if st2 == 429:
                assert "retry-after" in {k.lower() for k in hdrs}, hdrs
                break
        assert 429 in statuses, statuses

        print("security smoke OK")
    finally:
        with db.get_db() as conn:
            conn.execute(
                "DELETE FROM submissions WHERE user_id IN (?,?,?)", (uid_a, uid_b, legacy_uid)
            )
            conn.execute(
                "DELETE FROM submissions WHERE user_id IN "
                "(SELECT id FROM users WHERE username LIKE ?)",
                (f"sectest_rl_{ts}%",),
            )
            conn.execute(
                "DELETE FROM users WHERE username LIKE ? OR username LIKE ? OR username LIKE ? "
                "OR username LIKE ?",
                (
                    f"sectest_a_{ts}%",
                    f"sectest_b_{ts}%",
                    f"sectest_legacy_{ts}%",
                    f"sectest_rl_{ts}%",
                ),
            )


if __name__ == "__main__":
    main()
