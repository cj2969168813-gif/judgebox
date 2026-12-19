import sqlite3

c = sqlite3.connect("data/judgebox.db")
ids = [r[0] for r in c.execute("select id from users where username like 'ux_%'")]
print("ux users", ids)
if ids:
    q = ",".join("?" * len(ids))
    c.execute(f"delete from solution_likes where user_id in ({q})", ids)
    c.execute(f"delete from problem_comments where user_id in ({q})", ids)
    c.execute(f"delete from follows where follower_id in ({q}) or followee_id in ({q})", ids + ids)
    c.execute(f"delete from submissions where user_id in ({q})", ids)
    c.execute(f"delete from users where id in ({q})", ids)
    c.commit()
print("users now", [r[0] for r in c.execute("select username from users")])
print("subs now", c.execute("select count(*) from submissions").fetchone()[0])
print("public subs", c.execute("select count(*) from submissions where is_public=1").fetchone()[0])
