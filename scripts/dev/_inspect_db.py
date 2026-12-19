import sqlite3
c = sqlite3.connect('data/judgebox.db')
for t in ['users', 'submissions', 'solution_likes', 'problem_comments', 'follows']:
    print(t, [r[1] for r in c.execute(f'pragma table_info({t})')])
print('ux users:', list(c.execute("select id, username from users where username like 'ux_%' or username like 'p2test_%'")))
print('other users:', list(c.execute("select id, username from users where username not like 'ux_%' and username not like 'p2test_%'")))
