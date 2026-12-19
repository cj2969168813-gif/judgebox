"""开发辅助：打印本地 SQLite 数据与题目目录概况。用法：python scripts/dev/_db_info.py [db路径]"""
import glob
import json
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
c = sqlite3.connect(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'data', 'judgebox.db'))
tables = [r[0] for r in c.execute("select name from sqlite_master where type='table'")]
for t in tables:
    print(t, c.execute(f"select count(*) from {t}").fetchone()[0])
print('users:', list(c.execute('select id, username, substr(password_hash,1,16), created_at from users')))
print('subs by user:', list(c.execute('select user_id, count(*) from submissions group by user_id')))
print('recent subs:', list(c.execute('select id, user_id, verdict, created_at from submissions order by id desc limit 5')))
print('comments:', list(c.execute('select id, problem_id, user_id from problem_comments')))
print('likes:', list(c.execute('select submission_id, user_id from solution_likes')))
print('follows:', list(c.execute('select follower_id, followee_id from follows')))
problems = []
for p in sorted(glob.glob(os.path.join(ROOT, 'problems', '*', 'problem.json'))):
    try:
        d = json.load(open(p, encoding='utf-8'))
        problems.append((d.get('id'), d.get('user_id'), d.get('is_public')))
    except Exception as e:
        problems.append((os.path.basename(os.path.dirname(p)), 'ERR', str(e)[:30]))
print('problems:', len(problems), problems)
