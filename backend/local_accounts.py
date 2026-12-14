"""Local test accounts (not from the intranet), for trying the workflow with different roles.

Run inside the backend container, e.g.
  docker compose exec cutout python local_accounts.py add test_marketing marketing "測試市場部"
  docker compose exec cutout python local_accounts.py add test_purchaser purchaser "測試採購"
  docker compose exec cutout python local_accounts.py list
  docker compose exec cutout python local_accounts.py remove test_marketing
A random password is printed when none is given. Remove the accounts after testing.
"""
import json
import secrets
import sys
import time

try:
    from .auth import ROLE_PERMISSIONS, database, password_hash, remember_user
except ImportError:
    from auth import ROLE_PERMISSIONS, database, password_hash, remember_user


def add(username, role, name, password=None):
    if role not in ROLE_PERMISSIONS:
        raise SystemExit(f'角色須為：{"、".join(ROLE_PERMISSIONS)}')
    if not 1 <= len(username) <= 80 or not username.replace('_', '').replace('-', '').isalnum():
        raise SystemExit('帳號只可用英文字母、數字、_ 或 -，最多 80 字')
    password = password or secrets.token_urlsafe(9)
    salt = secrets.token_hex(16)
    with database() as db:
        if db.execute('SELECT 1 FROM administrator WHERE username=?', (username,)).fetchone():
            raise SystemExit('此帳號名稱已是管理員帳號')
        db.execute('INSERT INTO local_accounts VALUES(?,?,?,?,?,?) ON CONFLICT(username) DO UPDATE SET name=excluded.name, '
                   'salt=excluded.salt, password_hash=excluded.password_hash, roles=excluded.roles',
                   (username, name, salt, password_hash(password, salt), json.dumps([role]), time.time()))
        # Known immediately, so the account can be chosen as assignee or final approver before its first login.
        remember_user(db, username, name, [role], [], time.time())
        db.execute('DELETE FROM sessions WHERE username=?', (username,))   # a changed role or password applies at next login
    return password


def remove(username):
    with database() as db:
        found = db.execute('DELETE FROM local_accounts WHERE username=?', (username,)).rowcount
        db.execute('DELETE FROM sessions WHERE username=?', (username,))
        db.execute('DELETE FROM known_users WHERE username=?', (username,))
    return bool(found)


def accounts():
    with database() as db:
        return [(r['username'], r['name'], json.loads(r['roles'])) for r in db.execute('SELECT * FROM local_accounts ORDER BY username')]


if __name__ == '__main__':
    command, *args = sys.argv[1:] or ['help']
    if command == 'add' and len(args) in (2, 3, 4):
        username, role = args[0], args[1]
        password = add(username, role, args[2] if len(args) > 2 else username, args[3] if len(args) > 3 else None)
        print(f'已建立本地測試帳號 {username}（{role}），密碼：{password}')
    elif command == 'remove' and len(args) == 1:
        print('已刪除' if remove(args[0]) else '找不到此帳號')
    elif command == 'list':
        for username, name, roles in accounts():
            print(username, name, ','.join(roles))
    else:
        print(__doc__)
