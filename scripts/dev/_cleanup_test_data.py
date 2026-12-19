"""Remove test users/problems/submissions created by automated UX/API tests.
Only touches accounts matching test prefixes (ux_, dbg, probe_, p2test_, wsprobe_) and
problems whose directory is owned by those accounts. Keeps original users/problems.
"""
import shutil
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DB = ROOT / "data" / "judgebox.db"
PROBLEMS = ROOT / "problems"
PREFIXES = ("ux_", "dbg", "probe_", "p2test_", "wsprobe_")


def main():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    users = conn.execute("select id, username from users").fetchall()
    test_ids = [u["id"] for u in users if u["username"].startswith(PREFIXES)]
    print("test users:", [(u["id"], u["username"]) for u in users if u["id"] in test_ids])
    # Problems owned by test users
    test_problems = []
    for d in PROBLEMS.iterdir():
        j = d / "problem.json"
        if j.is_file():
            import json
            try:
                meta = json.loads(j.read_text(encoding="utf-8"))
            except Exception:
                continue
            if meta.get("user_id") in test_ids:
                test_problems.append(meta.get("id") or d.name)
    print("owned test problems:", test_problems)
    # Submissions by test users
    sub_ids = [r["id"] for r in conn.execute(
        f"select id from submissions where user_id in ({','.join('?'*len(test_ids))})", test_ids)] if test_ids else []
    print("test submissions:", len(sub_ids))
    # Also submissions on owned test problems
    for pid in test_problems:
        sub_ids += [r[0] for r in conn.execute("select id from submissions where problem_id=?", (pid,))]
    sub_ids = sorted(set(sub_ids))
    # delete dependents
    if sub_ids:
        conn.executemany("delete from solution_likes where submission_id=?", [(s,) for s in sub_ids])
        conn.executemany("delete from submissions where id=?", [(s,) for s in sub_ids])
    if test_ids:
        conn.executemany("delete from problem_comments where user_id=?", [(u,) for u in test_ids])
        conn.executemany("delete from follows where follower_id=? or followee_id=?", [(u, u) for u in test_ids])
        conn.executemany("delete from solution_likes where user_id=?", [(u,) for u in test_ids])
        conn.executemany("delete from users where id=?", [(u,) for u in test_ids])
    for pid in test_problems:
        conn.execute("delete from problem_comments where problem_id=?", (pid,))
        conn.execute("delete from submissions where problem_id=?", (pid,))
    # clean traces of removed problems in comments/likes
    conn.commit()
    for pid in test_problems:
        d = PROBLEMS / pid
        if d.is_dir():
            shutil.rmtree(d)
            print("removed dir", d)
    conn.close()
    print("done")


if __name__ == "__main__":
    main()
