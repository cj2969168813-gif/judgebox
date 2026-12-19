"""Phase-3 API smoke test: follow, feed, following filter, user profile extras.

Run from D:\\黑客松\\judgebox\\backend with:
    .venv\\Scripts\\python.exe tests\\test_phase3_api.py
Requires backend on 127.0.0.1:8000. Cleans up its own test users/submissions.
"""
import json
import sys
import time
import urllib.request
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import database as db  # noqa: E402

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
    ua = f"p3test_a_{ts}"
    ub = f"p3test_b_{ts}"
    st, ra = req("POST", "/register", body={"username": ua, "password": "pass1234"})
    assert st == 200, (st, ra)
    tok_a, uid_a = ra["token"], ra["user_id"]
    st, rb = req("POST", "/register", body={"username": ub, "password": "pass1234"})
    assert st == 200, (st, rb)
    tok_b, uid_b = rb["token"], rb["user_id"]
    try:
        # Anonymous basics
        st, prof = req("GET", f"/users/{uid_b}")
        assert st == 200 and prof["username"] == ub, (st, prof)
        assert prof["is_following"] is False, prof
        st, _ = req("GET", "/following")
        assert st == 401, st
        st, _ = req("POST", f"/users/{uid_b}/follow")
        assert st == 401, st
        st, _ = req("GET", "/feed")
        assert st == 401, st

        # Self follow rejected; unknown user 404
        st, r = req("POST", f"/users/{uid_a}/follow", token=tok_a)
        assert st == 400, (st, r)
        st, r = req("POST", "/users/999999/follow", token=tok_a)
        assert st == 404, (st, r)

        # Follow B (toggle on), then toggle twice more to verify both directions
        st, r = req("POST", f"/users/{uid_b}/follow", token=tok_a)
        assert st == 200 and r.get("following") is True, (st, r)
        st, fol = req("GET", "/following", token=tok_a)
        assert st == 200 and uid_b in fol["following_ids"], (st, fol)
        assert fol["following_count"] == len(fol["following_ids"]) >= 1
        assert all(s["id"] != uid_b for s in fol["suggestions"]), fol["suggestions"]
        st, prof = req("GET", f"/users/{uid_b}", token=tok_a)
        assert prof["is_following"] is True and prof["followers"] == 1, prof
        st, prof_a = req("GET", f"/users/{uid_a}", token=tok_a)
        assert prof_a["following"] == 1, prof_a

        # Feed returns followed user's public AC solution with username + title
        st, plist = req("GET", "/problems")
        assert st == 200, (st, plist)
        public_problems = [p for p in plist.get("problems", []) if p.get("is_public", True)]
        assert public_problems, "no public problem available for feed test"
        pid = public_problems[0]["id"]
        sub_id = db.save_submission(
            pid, "print(1)", "AC", 1.0, 10, {"cases": []}, user_id=uid_b
        )
        with db.get_db() as conn:
            conn.execute("UPDATE submissions SET is_public=1 WHERE id=?", (sub_id,))
        st, feed = req("GET", "/feed", token=tok_a)
        assert st == 200, (st, feed)
        assert uid_b in feed["following_ids"], feed
        assert "suggestions" in feed and "problems" in feed, feed
        sols = [
            it for it in feed.get("items", [])
            if it.get("id") == sub_id or it.get("submission_id") == sub_id
        ]
        assert len(sols) == 1, feed
        assert sols[0].get("username") == ub, sols[0]
        assert sols[0].get("problem_title"), sols[0]

        # Unfollow (toggle off)
        st, r = req("POST", f"/users/{uid_b}/follow", token=tok_a)
        assert st == 200 and r.get("following") is False, (st, r)
        st, prof = req("GET", f"/users/{uid_b}", token=tok_a)
        assert prof["is_following"] is False and prof["followers"] == 0, prof
        st, fol = req("GET", "/following", token=tok_a)
        assert uid_b not in fol["following_ids"], fol
        print("phase3 API smoke OK")
    finally:
        with db.get_db() as conn:
            conn.execute("DELETE FROM follows WHERE follower_id IN (?,?) OR followee_id IN (?,?)", (uid_a, uid_b, uid_a, uid_b))
            conn.execute("DELETE FROM solution_likes WHERE user_id IN (?,?)", (uid_a, uid_b))
            conn.execute("DELETE FROM submissions WHERE user_id IN (?,?)", (uid_a, uid_b))
            conn.execute("DELETE FROM users WHERE id IN (?,?)", (uid_a, uid_b))


if __name__ == "__main__":
    main()
