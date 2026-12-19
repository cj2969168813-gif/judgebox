"""清理用户视角回归脚本（_ux_test*.js）产生的临时用户、题目与互动数据。

只删除用户名以 ux_ 开头、p2test_ 开头或 gentest 开头的测试账号及其拥有的题目、
提交、评论、点赞与关注关系；不触碰真实用户数据。
"""
import json
import os
import shutil
import sqlite3

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DB = os.path.join(ROOT, 'data', 'judgebox.db')
PROBLEMS = os.path.join(ROOT, 'problems')

conn = sqlite3.connect(DB)
ids = [r[0] for r in conn.execute(
    "select id from users where username like 'ux\\_%' escape '\\' "
    "or username like 'p2test\\_%' escape '\\' or username like 'gentest%'")]
print('test user ids:', ids)
if ids:
    q = ','.join('?' * len(ids))
    # 找出这些测试账号拥有的题目目录
    owned = []
    for d in os.listdir(PROBLEMS):
        meta = os.path.join(PROBLEMS, d, 'problem.json')
        if not os.path.isfile(meta):
            continue
        try:
            data = json.load(open(meta, encoding='utf-8'))
        except Exception:
            continue
        if data.get('user_id') in ids:
            owned.append(d)
    print('owned problems:', owned)
    for d in owned:
        shutil.rmtree(os.path.join(PROBLEMS, d), ignore_errors=True)
    for t, col in (('solution_likes', 'user_id'), ('problem_comments', 'user_id')):
        conn.execute(f'delete from {t} where {col} in ({q})', ids)
    if owned:
        qp = ','.join('?' * len(owned))
        conn.execute(f'delete from submissions where problem_id in ({qp})', owned)
        conn.execute(f'delete from solution_likes where submission_id in (select id from submissions where problem_id in ({qp}))', owned)
        conn.execute(f'delete from problem_comments where problem_id in ({qp})', owned)
    conn.execute(f'delete from follows where follower_id in ({q}) or followee_id in ({q})', ids + ids)
    conn.execute(f'delete from submissions where user_id in ({q})', ids)
    conn.execute(f'delete from users where id in ({q})', ids)
    conn.commit()
print('users:', list(conn.execute('select id, username from users')))
print('submissions by user:', list(conn.execute('select user_id, count(*) from submissions group by user_id')))
print('problems dirs:', len(os.listdir(PROBLEMS)))
conn.close()
