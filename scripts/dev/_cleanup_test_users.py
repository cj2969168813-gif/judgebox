import shutil, sqlite3
from pathlib import Path

c = sqlite3.connect("data/judgebox.db")
ids = [r[0] for r in c.execute("select id from users where username like 'p2test_%' or username like 'px3_%' or username like 'sec_%'")]
names = [r[0] for r in c.execute("select username from users where id in (%s)" % ",".join("?" * len(ids)), ids)] if ids else []
print("test users", ids, names)
if ids:
    q = ",".join("?" * len(ids))
    owned = [r[0] for r in c.execute(f"select id from problems where user_id in ({q})", ids)]
    for r in c.execute(f"select id from problems where user_id in ({q})", ids):
        pass
    c.execute(f"delete from solution_likes where user_id in ({q})", ids)
    c.execute(f"delete from problem_comments where user_id in ({q})", ids)
    c.execute(f"delete from follows where follower_id in ({q}) or followee_id in ({q})", ids + ids)
    c.execute(f"delete from submissions where user_id in ({q})", ids)
    c.execute(f"delete from users where id in ({q})", ids)
    c.commit()
print("users now", [r[0] for r in c.execute("select username from users")])
print("subs now", c.execute("select count(*) from submissions").fetchone()[0])
print("public subs", c.execute("select count(*) from submissions where is_public=1").fetchone()[0])
