"""版本號及頁面錯誤回報：知道伺服器上跑的是哪一版，頁面出錯或崩潰時不用再靠截圖查原因。"""
import hashlib
import json
import logging
import os
import sqlite3
import time
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request

router = APIRouter(prefix='/api/client-errors')
logger = logging.getLogger('poster.client')
KEEP = 500          # 只保留最近的頁面錯誤
PER_MINUTE = 30     # 每人每分鐘最多記錄的錯誤（頁面錯誤迴圈不可塞滿資料庫）
_recent = {}


def backend_version():
    """後端版本：所有程式模組內容的雜湊（測試不計），與 scripts/version.py 的計法相同。"""
    files = sorted(p for p in Path(__file__).resolve().parent.glob('*.py')
                   if not p.name.startswith(('test_', 'zz_')) and p.name != '__init__.py')
    digest = hashlib.sha1()
    for path in files:
        digest.update(path.name.encode() + b'\0' + path.read_bytes())
    return digest.hexdigest()[:10]


VERSION = os.environ.get('POSTER_VERSION') or backend_version()


def connect():
    root = Path(os.environ.get('POSTER_DATA_DIR', './data'))
    root.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(root / 'diagnostics.sqlite3', timeout=30)
    db.row_factory = sqlite3.Row
    db.execute('CREATE TABLE IF NOT EXISTS client_errors(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, username TEXT, '
               'kind TEXT, message TEXT, detail TEXT, page TEXT, web_version TEXT, agent TEXT)')
    return db


def record(user, body, agent=''):
    if not isinstance(body, dict):
        raise HTTPException(422, '資料格式不正確')
    name = user.get('username') or ''
    window = [t for t in _recent.get(name, []) if time.time() - t < 60]
    if len(window) >= PER_MINUTE:
        return {'ok': False}
    _recent[name] = window + [time.time()]
    text = lambda key, limit: str(body.get(key) or '')[:limit]
    row = (time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), name, text('kind', 40), text('message', 1000),
           text('detail', 6000), text('page', 300), text('version', 40), str(agent or '')[:300])
    logger.error('client %s %s %s: %s', row[2], name, row[5], row[3])
    db = connect()
    try:
        with db:
            db.execute('INSERT INTO client_errors(at,username,kind,message,detail,page,web_version,agent) VALUES(?,?,?,?,?,?,?,?)', row)
            db.execute('DELETE FROM client_errors WHERE id <= (SELECT MAX(id) FROM client_errors) - ?', (KEEP,))
    finally:
        db.close()
    return {'ok': True}


def recent(user, limit=100):
    if 'admin' not in user['permissions']:
        raise HTTPException(403, '只有管理員可以查看頁面錯誤記錄')
    db = connect()
    try:
        return [dict(r) for r in db.execute('SELECT * FROM client_errors ORDER BY id DESC LIMIT ?', (max(1, min(int(limit), KEEP)),))]
    finally:
        db.close()


@router.post('')
async def client_error(request: Request):
    raw = await request.body()
    if len(raw) > 16 * 1024:
        raise HTTPException(413, '資料過大')
    try:
        body = json.loads(raw or b'{}')
    except ValueError:
        raise HTTPException(422, '資料格式不正確') from None
    return record(request.state.user, body, request.headers.get('user-agent'))


@router.get('')
def client_errors(request: Request, limit: int = 100):
    return recent(request.state.user, limit)
