"""買手負責的品類（採購部 coi 系統的 PUR- 角色，例如 PUR-01＝朱古力）。

管理員上傳 coi 查詢結果（CSV）：每位買手的帳號、名稱及 PUR- 角色。商品的品類來自改價表 ItemInfo 的
ItemCategory（例如「朱古力」），與角色名稱（去掉 PUR）對應；採購核對時每件商品須由負責該品類的買手簽名。
沒有買手負責的品類（例如 家庭用品及雜貨），任何買手均可核對。
"""
import csv
import io
import json
import os
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool

try:
    from .auth import require
except ImportError:
    from auth import require

router = APIRouter()
# 商品分類與角色名稱不完全相同的對照（ItemCategory → 角色名稱）。
ALIASES = {'急凍食品': '冷凍,急凍食品', '冷凍食品': '冷凍,急凍食品'}


def norm(value):
    return re.sub(r'\s+', '', str(value or '')).replace('，', ',').removeprefix('PUR')


def connect():
    root = Path(os.environ.get('POSTER_DATA_DIR', './data'))
    root.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(root / 'workflow.sqlite3', timeout=30)
    db.row_factory = sqlite3.Row
    db.executescript('''
      CREATE TABLE IF NOT EXISTS buyer_roles(code TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS buyer_categories(username TEXT PRIMARY KEY, name TEXT NOT NULL, codes TEXT NOT NULL,
        updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
    ''')
    return db


def parse_upload(data):
    """coi 查詢結果：每人一行（username, display_name, role_codes, categories）或每個角色一行
    （username, display_name, role_code, role_name[, user_status]）。返回 ({username: (name, codes)}, {code: name})."""
    try:
        reader = csv.DictReader(io.StringIO(data.decode('utf-8-sig'), newline=''))
        rows = list(reader)
    except UnicodeDecodeError as exc:
        raise HTTPException(422, '請上傳 UTF-8 CSV（DBeaver 匯出的 CSV 即可）') from exc
    except csv.Error as exc:
        raise HTTPException(422, '買手 CSV 格式不正確或欄位過長') from exc
    fields = set(reader.fieldnames or [])
    if 'username' not in fields or not ({'role_codes', 'categories'} <= fields or {'role_code', 'role_name'} <= fields):
        raise HTTPException(422, 'CSV 須有 username、display_name 及 role_codes／categories（或 role_code／role_name）欄')
    people, roles = {}, {}
    for row in rows:
        username = (row.get('username') or '').strip()
        if not username or (row.get('user_status') or 'Y').strip().upper() != 'Y':
            continue
        if 'role_codes' in row:
            codes = [c.strip() for c in (row['role_codes'] or '').split(',') if c.strip()]
            names = [n.strip() for n in (row['categories'] or '').split('、')]
            pairs = list(zip(codes, names)) if len(codes) == len(names) else [(c, '') for c in codes]
        else:
            pairs = [((row.get('role_code') or '').strip(), (row.get('role_name') or '').strip())]
        name, codes = people.get(username, ((row.get('display_name') or username).strip(), []))
        for code, role_name in pairs:
            if not code.startswith('PUR-'):
                continue
            if code not in codes:
                codes.append(code)
            if role_name:
                roles[code] = role_name
        people[username] = (name, codes)
    if not people:
        raise HTTPException(422, 'CSV 沒有有效的買手（需要 PUR- 角色及狀態 Y 的帳號）')
    return people, roles


def save_upload(user, data):
    people, roles = parse_upload(data)
    stamp = datetime.now(timezone.utc).isoformat()
    db = connect()
    try:
        with db:
            db.execute('DELETE FROM buyer_categories')   # 以最新一次匯出為準（離職或調職的買手會移除）
            db.executemany('INSERT INTO buyer_categories VALUES(?,?,?,?,?)',
                           [(u, n, json.dumps(c), stamp, user['username']) for u, (n, c) in people.items()])
            db.executemany('INSERT OR REPLACE INTO buyer_roles VALUES(?,?)', roles.items())
    finally:
        db.close()
    return buyer_index()


def buyer_index():
    db = connect()
    try:
        roles = {r['code']: r['name'] for r in db.execute('SELECT * FROM buyer_roles')}
        buyers = [{'username': r['username'], 'name': r['name'], 'codes': json.loads(r['codes']), 'updated_at': r['updated_at']}
                  for r in db.execute('SELECT * FROM buyer_categories ORDER BY username')]
    finally:
        db.close()
    return {'roles': roles, 'buyers': buyers}


class Directory:
    """Lookups for one request: product category → PUR role → responsible buyers."""
    def __init__(self):
        index = buyer_index()
        self.roles = index['roles']
        self.by_name = {norm(name): code for code, name in self.roles.items()}
        self.buyers = index['buyers']

    def role_of(self, category):
        key = norm(category)
        return (self.by_name.get(key) or self.by_name.get(norm(ALIASES.get(key, key)))) if key else None

    def responsible(self, category):
        code = self.role_of(category)
        return [b for b in self.buyers if code in b['codes']] if code else []

    def is_buyer_of(self, user, category):
        people = {str(user.get('username') or '').casefold(), str(user.get('name') or '').casefold()}
        return any({b['username'].casefold(), b['name'].casefold()} & people for b in self.responsible(category))

    def counts(self, signer, category):
        """Whether this signature counts: by a responsible buyer, or anyone when nobody is responsible."""
        responsible = self.responsible(category)
        return not responsible or self.is_buyer_of({'username': signer['username'], 'name': signer['name']}, category)


@router.get('/api/buyers')
def buyers(request: Request):
    return buyer_index()


@router.put('/api/buyers')
async def upload_buyers(request: Request):
    user = require(request, 'admin', '只有管理員可以更新買手品類')
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 2 * 1024 * 1024:
            raise HTTPException(413, 'CSV 不可超過 2 MB')
        body.extend(chunk)
    return await run_in_threadpool(save_upload, user, bytes(body))
