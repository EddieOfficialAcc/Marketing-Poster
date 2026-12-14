"""Poster production workflow (每週產品減價推廣 POP), following the agreed business flow:

  採購 submit products, prices and dates (activity sheet)
  → 市場部 check and adjust the auto-generated POP, then submit it for 採購 review
  → 採購 approve, or reply with changes (any number of rounds)
  → at the review deadline the POP is locked and goes to the designated final approver
  → after final approval 市場部 / 倉務 export the print file.

States
  submitted     待處理       採購 submitted the sheet; waiting for 市場部
  in_design     製作中       a 市場部 designer is preparing the POP
  pur_review    待採購審核   POP preview attached; waiting for 採購 to approve or reply with changes
  revising      待修改       採購 (or the final approver) asked for changes; 市場部 revising
  final_review  待最終審批   locked: no more edits; waiting for the designated final approver
  approved      已批核       final; may be exported for printing
  returned      已退回       sent back to 採購 to correct the sheet
  cancelled     已取消

Every change is an event (who, when, from → to, comment). Campaigns archived before the workflow
existed are listed too, derived from their latest archived version, and adopted on first action.
"""
import base64
import csv
import io
import json
import logging
import os
import re
import sqlite3
import threading
import time
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Callable, NamedTuple
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response
from PIL import Image
from starlette.concurrency import run_in_threadpool

try:
    from .auth import require, database as auth_database
    from .archives import connect as archive_db, content_fingerprint, delete_campaign_versions
    from .campaigns import parse_campaign, check_campaign, apply_edits, LAYOUT_NAMES
    from .origin_flags import find_flag
    from .deliverables import images_zip, final_excel
    from .materials import activity_choice, activity_dates, remind_activity_deadlines, check_activity_period
    from .price_sheet import is_price_sheet, parse_price_sheet, poster_csv, MAX_SLOTS, TEXT_LIMITS
    from .buyers import Directory, buyer_index
    from .rules import code_key, code_keys, same_code
    from . import notify
except ImportError:
    from auth import require, database as auth_database
    from archives import connect as archive_db, content_fingerprint, delete_campaign_versions
    from campaigns import parse_campaign, check_campaign, apply_edits, LAYOUT_NAMES
    from origin_flags import find_flag
    from deliverables import images_zip, final_excel
    from materials import activity_choice, activity_dates, remind_activity_deadlines, check_activity_period
    from price_sheet import is_price_sheet, parse_price_sheet, poster_csv, MAX_SLOTS, TEXT_LIMITS
    from buyers import Directory, buyer_index
    from rules import code_key, code_keys, same_code
    import notify

logger = logging.getLogger(__name__)
router = APIRouter(prefix='/api/workflow')
MAX_SHEET = 20 * 1024 * 1024   # 採購的改價表（.xlsb）約 3 MB，含多個工作表
SYSTEM = {'username': 'system', 'name': '系統'}
# 流程：採購上傳改價表 → 市場部開始製作 → 第一輪（買手 → 組長 → 採購主管 → 市場部確認）→ 第二輪（同上）→ 市場部主管確認 → 可印刷。
# 「製作中」即第一輪、「待修改」即第二輪（沿用原有狀態值，舊資料不用轉換）；pur_review 只屬舊流程。
STATUS_NAMES = {'submitted': '待製作', 'in_design': '第一輪', 'pur_review': '待採購審核（舊流程）', 'revising': '第二輪',
                'final_review': '待市場部主管確認', 'approved': '可印刷', 'returned': '已退回', 'cancelled': '已取消'}
TABS = {'round1': ('submitted', 'in_design', 'pur_review', 'returned'),
        'round2': ('revising', 'final_review'),
        'done': ('approved', 'cancelled')}
TABS['processing'] = TABS['round1'] + TABS['round2']   # 舊連結及報表
STEPS = ['採購上傳', '市場部製作', '第一輪確認', '第二輪確認', '市場部主管確認', '可印刷']
STEP_OF = {'submitted': 1, 'returned': 0, 'in_design': 2, 'pur_review': 2, 'revising': 3, 'final_review': 4, 'approved': 6, 'cancelled': -1}
ROUND_OF = {'in_design': 1, 'pur_review': 1, 'revising': 2, 'final_review': 2}
# 每輪：市場部完成海報（生成預覽後提交）→ 買手確認（只作記錄）→ 組長 → 採購主管 → 市場部確認，依次進行。
STAGES = ('design', 'leads', 'supervisor', 'marketing')
STAGE_NAMES = {'design': '市場部完成海報', 'buyers': '買手確認', 'leads': '採購組長確認', 'supervisor': '採購主管確認',
               'marketing': '市場部確認', 'final': '市場部主管確認'}
EDITABLE = ('submitted', 'in_design', 'revising', 'returned')   # the poster may be changed and saved
LOCKED = ('final_review', 'approved')
MAX_ROUNDS = 2   # 採購只作兩輪核對；第二輪提交後鎖定，交市場部主管最終確認
PRIORITIES = {'high': '高（1天內）', 'normal': '中（3天內）', 'low': '低（7天內）'}
ACTION_NAMES = {'edit': '編輯海報', 'submit': '提交活動表', 'resubmit': '重新提交活動表', 'claim': '接手製作', 'assign': '指派負責人',
                'save': '保存海報', 'submit_review': '提交採購審核', 'approve': '採購主管提交', 'request_changes': '要求修改',
                'review': '核對海報', 'final_approve': '最終確認', 'final_reject': '最終審批要求修改', 'auto_lock': '到期鎖定',
                'set_final': '指定最終審批人', 'derive': '選出 A3 商品', 'set_pop': '修改 POP Code', 'export': '匯出印刷檔',
                'return': '退回採購', 'cancel': '取消申請', 'reopen': '重新開啟',
                # names kept for events recorded before the current flow
                'confirm': '確認海報', 'send_back': '退回買手修改', 'edited_after_confirm': '確認後再修改', 'confirm_round': '確認', 'confirm_buyer': '買手確認'}
NEEDS_REASON = ('return', 'request_changes', 'final_reject', 'reopen', 'cancel', 'send_back')


def now():
    return datetime.now(timezone.utc).isoformat()


# 流程角色名單（採購組長、採購主管、市場部主管）：管理員在「權限對應」設定，存於資料庫；未設定時沿用 .env。
ROLE_SETTINGS = {'POSTER_PURCHASE_LEADS': ('leads', '採購組長'), 'POSTER_PURCHASE_SUPERVISORS': ('supervisors', '採購主管'),
                 'POSTER_MARKETING_SUPERVISORS': ('marketingSupervisors', '市場部主管')}
ROLE_DEFAULTS = {'POSTER_PURCHASE_LEADS': 'kunyang,kellylau', 'POSTER_PURCHASE_SUPERVISORS': 'Patrick Chan', 'POSTER_MARKETING_SUPERVISORS': 'Avis Got'}
_role_cache = {'at': 0.0, 'values': {}, 'dir': None}


def role_overrides():
    import time
    data_dir = os.environ.get('POSTER_DATA_DIR', './data')
    if time.monotonic() - _role_cache['at'] > 30 or _role_cache['dir'] != data_dir:
        db = connect()
        try:
            rows = db.execute('SELECT key, value FROM role_settings').fetchall()
        finally:
            db.close()
        _role_cache.update(at=time.monotonic(), dir=data_dir, values={r['key']: json.loads(r['value']) for r in rows})
    return _role_cache['values']


def people_list(name, default):
    saved = role_overrides().get(name)
    if saved:
        return list(saved)
    return [s.strip() for s in os.environ.get(name, default).split(',') if s.strip()]


def configured_people(name, default):
    return {s.casefold() for s in people_list(name, default)}


def role_settings():
    saved = role_overrides()
    return {key: {'label': label, 'people': people_list(env, ROLE_DEFAULTS[env]), 'custom': bool(saved.get(env)),
                  'default': [s.strip() for s in os.environ.get(env, ROLE_DEFAULTS[env]).split(',') if s.strip()]}
            for env, (key, label) in ROLE_SETTINGS.items()}


def save_role_settings(user, body):
    if 'admin' not in user['permissions']:
        raise HTTPException(403, '只有管理員可以設定流程角色')
    if not isinstance(body, dict):
        raise HTTPException(422, '資料格式不正確')
    if not any(key in body for key, _ in ROLE_SETTINGS.values()):
        raise HTTPException(422, '請先載入流程角色再保存')
    db = connect()
    try:
        with db:
            for env, (key, label) in ROLE_SETTINGS.items():
                if key not in body:
                    continue
                people = body[key]
                if not isinstance(people, list) or len(people) > 20 or not all(isinstance(p, str) and len(p.strip()) <= 80 for p in people):
                    raise HTTPException(422, f'{label}名單格式不正確（最多 20 人）')
                people = list(dict.fromkeys(p.strip() for p in people if p.strip()))
                if people:
                    db.execute('INSERT OR REPLACE INTO role_settings VALUES(?,?,?,?)', (env, json.dumps(people, ensure_ascii=False), user['name'], now()))
                else:   # 清空＝沿用 .env 預設
                    db.execute('DELETE FROM role_settings WHERE key=?', (env,))
    finally:
        db.close()
    _role_cache['at'] = 0.0
    return role_settings()


def named(user, people):
    return bool({str(user.get('username') or '').casefold(), str(user.get('name') or '').casefold()} & people)


def is_pur_supervisor(user):
    """採購主管（預設 Patrick Chan）：買手全部核對後提交給市場部。"""
    p = set(user['permissions'])
    return 'admin' in p or ('submit' in p and named(user, configured_people('POSTER_PURCHASE_SUPERVISORS', 'Patrick Chan')))


def is_mkt_supervisor(user):
    """市場部主管（預設 Avis Got）：採購第二輪提交後作最終確認。"""
    p = set(user['permissions'])
    return 'admin' in p or ('edit' in p and named(user, configured_people('POSTER_MARKETING_SUPERVISORS', 'Avis Got')))


# 採購組長：預設按 coi 帳號（Kun Yang＝kunyang、Kelly Lau＝kellylau）；亦可填顯示名稱。
LEADS_DEFAULT = 'kunyang,kellylau'


def display_names(configured, buyers):
    """設定的帳號或名稱 → 顯示名稱（按買手名單；找不到則照原文）。"""
    out = []
    for entry in configured:
        hit = next((b for b in buyers if entry.casefold() in (b['username'].casefold(), b['name'].casefold())), None)
        name = hit['name'] if hit else entry
        if name not in out:
            out.append(name)
    return out


def is_purchase_lead(user):
    """採購組長（預設 Shang kun Yang、Kelly Lau，任一人確認即可）。"""
    p = set(user['permissions'])
    return 'admin' in p or ('submit' in p and named(user, configured_people('POSTER_PURCHASE_LEADS', LEADS_DEFAULT)))


def same_person(user, person):
    return bool({str(user.get('username') or '').casefold(), str(user.get('name') or '').casefold()}
                & {str(person.get('username') or '').casefold(), str(person.get('name') or '').casefold()} - {''})


def all_buyers():
    """所有買手：買手名單（上傳的買手品類名單，未登入過亦列出）＋曾登入的採購帳號；按名稱去重。
    買手確認只作記錄，任何買手都可確認（包括代其他買手確認）。"""
    people = {}
    for b in buyer_index()['buyers']:
        people.setdefault(b['name'].casefold(), {'username': b['username'], 'name': b['name']})
    with auth_database() as db:
        rows = db.execute('SELECT username, name, roles FROM known_users ORDER BY name').fetchall()
    for r in rows:
        if 'purchaser' in json.loads(r['roles'] or '[]') and not any(same_person(dict(r), p) for p in people.values()):
            people[r['name'].casefold()] = {'username': r['username'], 'name': r['name']}
    # 採購組長及採購主管有各自的確認步驟，不列入買手確認。
    own_step = configured_people('POSTER_PURCHASE_LEADS', LEADS_DEFAULT) | configured_people('POSTER_PURCHASE_SUPERVISORS', 'Patrick Chan')
    return sorted((p for p in people.values() if not named(p, own_step)), key=lambda p: p['name'])


def buyer_roster():
    """買手確認名單及顯示名稱用的完整買手名單（另一個連線：在操作的交易外先讀好）。"""
    return {'buyers': all_buyers(), 'directory': buyer_index()['buyers']}


def round_progress(db, row, campaign_id=None, roster=None):
    """本輪確認情況：買手確認（只作記錄，不阻擋流程）＋組長 → 採購主管 → 市場部（依次確認）。
    {round, stages:[{key, name, done, record, anyOne, people:[{name, username, done, at}]}], current}"""
    campaign_id = campaign_id or row['campaign_id']
    round_no = ROUND_OF.get(row['status'])
    if not round_no:
        return None
    if row['status'] == 'pur_review':
        # 舊流程「待採購審核」：新流程已沒有「採購主管提交／要求修改」按鈕，改按每輪確認推進（按已提交的輪次）。
        round_no = min(max(row['review_round'] or 1, 1), MAX_ROUNDS)
    if row['status'] == 'final_review':
        # 待最終確認：顯示最後走過的一輪（第一輪沒有修改時不用第二輪；由 A2 選出的 A3 只走第一輪）。
        if not db.execute('SELECT 1 FROM round_confirms WHERE campaign_id=? AND round=2 LIMIT 1', (campaign_id,)).fetchone():
            round_no = 1
    confirms = {}
    for c in db.execute('SELECT * FROM round_confirms WHERE campaign_id=? AND round=? ORDER BY at', (campaign_id, round_no)):
        confirms.setdefault(c['stage'], []).append(dict(c))
    roster = roster or buyer_roster()
    buyers = roster['buyers']
    buyer_done = confirms.get('buyers', [])
    people = [{'name': b['name'], 'username': b['username'], 'done': any(same_person(c, b) for c in buyer_done),
               'at': next((c['at'] for c in buyer_done if same_person(c, b)), None),
               'version': next((c.get('version') for c in buyer_done if same_person(c, b)), None)} for b in buyers]
    # 不在採購名單的確認人（例如管理員）亦列出。
    people += [{'name': c['name'], 'username': c['username'], 'done': True, 'at': c['at'], 'version': c.get('version')} for c in buyer_done
               if not any(same_person(c, b) for b in buyers)]
    # 市場部完成海報：有記錄即完成。舊流程「待採購審核」（市場部已提交）及本輪已有後面確認的舊任務亦當作已完成。
    sent_back = dict(row).get('sendback_round')   # 本輪被退回買手修改（舊資料沒有此欄）
    design = confirms.get('design', [])
    design_done = bool(design) or row['status'] == 'pur_review' or any(confirms.get(k) for k in ('leads', 'supervisor', 'marketing'))
    stages = [{'key': 'design', 'name': STAGE_NAMES['design'], 'record': False, 'anyOne': True, 'done': design_done,
               'people': [{'name': c['name'], 'username': c['username'], 'done': True, 'at': c['at'], 'version': c.get('version')} for c in design]
               or [{'name': row['assignee_name'] or '市場部', 'username': '', 'done': design_done, 'at': None}]},
              # 買手確認平時只作記錄；組長／採購主管退回本輪後，須至少一位買手重新確認，組長才可確認。
              {'key': 'buyers', 'name': STAGE_NAMES['buyers'], 'record': True, 'anyOne': False,
               'done': sent_back != round_no or bool(buyer_done), 'sentBack': sent_back == round_no, 'people': people}]
    directory = roster['directory']
    for key, names in (('leads', display_names(people_list('POSTER_PURCHASE_LEADS', LEADS_DEFAULT), directory)),
                       ('supervisor', display_names(people_list('POSTER_PURCHASE_SUPERVISORS', 'Patrick Chan'), directory)),
                       ('marketing', [row['assignee_name'] or '市場部'])):
        done = confirms.get(key, [])
        stages.append({'key': key, 'name': STAGE_NAMES[key], 'record': False, 'anyOne': True, 'done': bool(done),
                       'people': [{'name': c['name'], 'username': c['username'], 'done': True, 'at': c['at'], 'version': c.get('version')} for c in done]
                       or [{'name': n, 'username': '', 'done': False, 'at': None} for n in names]})
    if row['status'] == 'final_review':
        names = [row['final_approver_name']] if row['final_approver_name'] else people_list('POSTER_MARKETING_SUPERVISORS', 'Avis Got')
        stages.append({'key': 'final', 'name': STAGE_NAMES['final'], 'record': False, 'anyOne': True, 'done': False,
                       'people': [{'name': n, 'username': '', 'done': False, 'at': None} for n in names]})
    if row['status'] == 'final_review':
        # 已交最終確認：之前各步已完成或不需確認（例如本輪沒有修改，毋須市場部確認），目前一步是最終確認。
        for st in stages:
            if st['key'] != 'final' and not st['done']:
                st.update(done=True, people=[{'name': '（不需確認）', 'username': '', 'done': True, 'at': None}])
    current = next((st['key'] for st in stages if not st['done']), None)
    return {'round': round_no, 'stages': stages, 'current': current}


def may_confirm_stage(stage, user, progress):
    """此人可否在目前一步確認（管理員可代任何一步確認）。買手確認不在此列（只作記錄，見 confirm_buyer）。"""
    p = set(user['permissions'])
    if 'admin' in p:
        return stage in STAGES
    if stage == 'leads':
        return is_purchase_lead(user)
    if stage == 'supervisor':
        return is_pur_supervisor(user)
    if stage in ('design', 'marketing'):
        return 'edit' in p
    return False


def lead_or_supervisor(user):
    """採購組長或採購主管本人（管理員除外：測試時可代任何一步）。"""
    return 'admin' not in user['permissions'] and (is_purchase_lead(user) or is_pur_supervisor(user))


def buyer_confirmed(progress, user):
    buyers = next(st for st in progress['stages'] if st['key'] == 'buyers')
    return any(p['done'] and same_person(user, p) for p in buyers['people'])


def parse_moment(value):
    """An ISO date-time from the page (UTC 'Z' or with offset) → aware datetime, or None."""
    if not value:
        return None
    try:
        moment = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    except ValueError as exc:
        raise HTTPException(422, '審批截止時間格式不正確') from exc
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def connect():
    root = Path(os.environ.get('POSTER_DATA_DIR', './data'))
    root.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(root / 'workflow.sqlite3', timeout=30)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA journal_mode=WAL')
    db.executescript('''
      CREATE TABLE IF NOT EXISTS workflow(
        campaign_id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, start TEXT, end TEXT, stores TEXT,
        product_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'normal',
        due_date TEXT, note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL, created_by_name TEXT NOT NULL, created_at TEXT NOT NULL,
        assignee TEXT, assignee_name TEXT, submitted_by TEXT, submitted_by_name TEXT,
        confirmed_by TEXT, confirmed_by_name TEXT, confirmed_at TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_sheets(
        campaign_id TEXT PRIMARY KEY REFERENCES workflow(campaign_id), filename TEXT NOT NULL, kind TEXT NOT NULL,
        data BLOB NOT NULL, uploaded_by TEXT NOT NULL, uploaded_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id TEXT NOT NULL, at TEXT NOT NULL,
        actor TEXT NOT NULL, actor_name TEXT NOT NULL, action TEXT NOT NULL,
        from_status TEXT, to_status TEXT, comment TEXT NOT NULL DEFAULT '', version INTEGER);
      CREATE INDEX IF NOT EXISTS workflow_events_campaign ON workflow_events(campaign_id, id);
      -- 買手逐件核對（每輪）：每件商品至少一位買手簽名後，採購主管才可提交。
      CREATE TABLE IF NOT EXISTS role_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT);
      CREATE TABLE IF NOT EXISTS edit_locks(
        campaign_id TEXT PRIMARY KEY, username TEXT NOT NULL, name TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS review_signoffs(
        campaign_id TEXT NOT NULL, round INTEGER NOT NULL, node_id TEXT NOT NULL, username TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY(campaign_id, round, node_id, username));
      -- 審核意見標在海報上的位置（x、y 為海報寬高的比例 0–1）。
      CREATE TABLE IF NOT EXISTS review_comments(
        id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id TEXT NOT NULL, round INTEGER NOT NULL, x REAL NOT NULL, y REAL NOT NULL,
        node_id TEXT, text TEXT NOT NULL, author TEXT NOT NULL, author_name TEXT NOT NULL, at TEXT NOT NULL,
        resolved_by TEXT, resolved_by_name TEXT, resolved_at TEXT);
      -- 審核期間海報文字／價錢／圖片的修改記錄（改了什麼、由誰修改）。
      CREATE TABLE IF NOT EXISTS review_changes(
        id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id TEXT NOT NULL, round INTEGER NOT NULL, at TEXT NOT NULL,
        actor TEXT NOT NULL, actor_name TEXT NOT NULL, node_id TEXT, product TEXT NOT NULL, field TEXT NOT NULL, before TEXT, after TEXT);
      -- 每輪確認：買手 → 採購組長 → 採購主管 → 市場部（第一輪 round=1，第二輪 round=2）。
      CREATE TABLE IF NOT EXISTS round_confirms(
        campaign_id TEXT NOT NULL, round INTEGER NOT NULL, stage TEXT NOT NULL, username TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY(campaign_id, round, stage, username));
    ''')
    # 確認記錄所確認的海報版本（修訂號）：頁面顯示「某某確認了 V5」。
    if 'version' not in {row[1] for row in db.execute('PRAGMA table_info(round_confirms)')}:
        try:
            db.execute('ALTER TABLE round_confirms ADD COLUMN version INTEGER')
        except sqlite3.OperationalError as exc:
            if 'duplicate column' not in str(exc):
                raise
    columns = {row[1] for row in db.execute('PRAGMA table_info(workflow)')}
    for column, kind in (('final_approver', 'TEXT'), ('final_approver_name', 'TEXT'), ('lock_at', 'TEXT'),
                         ('review_round', 'INTEGER NOT NULL DEFAULT 0'), ('reminded_on', 'TEXT'), ('adopted', 'INTEGER NOT NULL DEFAULT 0'),
                         ('changes_digest', 'TEXT'), ('pop_no', 'INTEGER'), ('pop_suffix', 'TEXT'), ('lock_reminded', 'TEXT'), ('derived_from', 'TEXT'),
                         ('activity_id', 'TEXT'), ('material', 'TEXT'), ('activity_label', 'TEXT'), ('stage_notified', 'TEXT'),
                         ('sheet_pending', 'TEXT'), ('sendback_round', 'INTEGER'), ('sendback_digest', 'TEXT'), ('derive_key', 'TEXT'), ('submit_key', 'TEXT'),
                         ('derive_images', 'TEXT'), ('batch_id', 'TEXT')):
        if column not in columns:
            try:
                db.execute(f'ALTER TABLE workflow ADD COLUMN {column} {kind}')
            except sqlite3.OperationalError as exc:   # another connection added it first
                if 'duplicate column' not in str(exc):
                    raise
    # 海報編號（POP-5100 起）只發給新提交的申請；舊申請不補號。
    db.execute('CREATE UNIQUE INDEX IF NOT EXISTS workflow_pop_no ON workflow(pop_no)')
    if {'final_approver'} - columns:
        # States of the earlier flow: an internal 市場部 check (待確認) now is 採購 review; 已確認 is 已批核.
        with db:
            db.execute("UPDATE workflow SET status='pur_review' WHERE status='pending_confirm'")
            db.execute("UPDATE workflow SET status='approved' WHERE status='confirmed'")
    if 'derive_key' not in columns:
        # 較早由 A2 選出的 A3 沒有記下活動：補上 A2 的活動，活動進度才會列出它們。
        with db:
            db.execute('UPDATE workflow SET activity_id=(SELECT s.activity_id FROM workflow s WHERE s.campaign_id=workflow.derived_from) '
                       'WHERE derived_from IS NOT NULL AND activity_id IS NULL')
    if 'batch_id' not in columns and db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='price_batches'").fetchone():
        # 升級前由改價表建立的任務：按改價表記下的任務清單補上 batch_id。
        with db:
            for batch in db.execute("SELECT id, tasks FROM price_batches WHERE status='confirmed'").fetchall():
                for task in json.loads(batch['tasks'] or '[]'):
                    db.execute('UPDATE workflow SET batch_id=? WHERE campaign_id=? AND batch_id IS NULL', (batch['id'], task.get('campaign_id')))
    return db


def latest_versions(campaign_ids=None):
    """Latest archived version per campaign: summary plus campaign fields from the snapshot."""
    db = archive_db()
    try:
        query = ('SELECT id,campaign_id,sequence,revision,name,created_at,confirmed_by,poster_hash,digest,snapshot FROM versions v '
                 'WHERE sequence=(SELECT MAX(sequence) FROM versions w WHERE w.campaign_id=v.campaign_id)')
        args = []
        if campaign_ids is not None:
            if not campaign_ids:
                return {}
            query += ' AND campaign_id IN (' + ','.join('?'*len(campaign_ids)) + ')'
            args = list(campaign_ids)
        result = {}
        for row in db.execute(query, args):
            try:
                project = json.loads(row['snapshot'])
            except ValueError:
                project = {}
            campaign = project.get('campaign') or {}
            result[row['campaign_id']] = {
                'versionId': row['id'], 'sequence': row['sequence'], 'revision': row['revision'], 'savedAt': row['created_at'], 'digest': row['digest'],
                'contentDigest': content_fingerprint(project) if project else None,
                'confirmedBy': row['confirmed_by'], 'hasPoster': bool(row['poster_hash']), 'name': row['name'],
                'start': campaign.get('start', ''), 'end': campaign.get('end', ''), 'stores': campaign.get('stores', ''),
                'savedBy': project.get('savedBy', ''), 'products': sum(1 for n in project.get('nodes', []) if isinstance(n, dict) and n.get('type') == 'product')}
        return result
    finally:
        db.close()


def next_code(db):
    prefix = 'P' + datetime.now().strftime('%y%m') + '-'
    last = db.execute('SELECT code FROM workflow WHERE code LIKE ? ORDER BY length(code) DESC, code DESC LIMIT 1', (prefix+'%',)).fetchone()
    return f"{prefix}{int(last['code'].rsplit('-', 1)[1])+1 if last else 1:03d}"


POP_START = int(os.environ.get('POSTER_POP_START', '5100'))


def next_pop(db):
    """Next poster number (POP-5100, POP-5101, …): printed on the poster for printing and store requests."""
    last = db.execute('SELECT MAX(pop_no) FROM workflow').fetchone()[0]
    return max(last or 0, POP_START - 1) + 1


def pop_code(pop_no, suffix=None):
    return f'POP-{pop_no}' + (f'_{suffix}' if suffix else '') if pop_no else None


def event(db, campaign_id, user, action, before, after, comment='', version=None):
    db.execute('INSERT INTO workflow_events(campaign_id,at,actor,actor_name,action,from_status,to_status,comment,version) VALUES(?,?,?,?,?,?,?,?,?)',
               (campaign_id, now(), user['username'], user.get('name') or user['username'], action, before, after, comment, version))


def row_dict(row, version=None, user=None, db=None, roster=None):
    item = dict(row)
    item.setdefault('final_approver', None)
    item.setdefault('final_approver_name', None)
    item.setdefault('lock_at', None)
    item.setdefault('review_round', 0)
    item.setdefault('adopted', 0)
    item['pop_code'] = pop_code(item.get('pop_no'), item.get('pop_suffix'))
    item['statusName'] = STATUS_NAMES[item['status']]
    item['priorityName'] = PRIORITIES.get(item['priority'], '')
    item['step'] = STEP_OF[item['status']]
    item['steps'] = STEPS
    item['version'] = version
    item['legacy'] = False
    item['locked'] = item['status'] in LOCKED
    item['unchanged_since_review'] = unchanged_since_review(item, version)
    item['progress'] = None
    if item['status'] in ROUND_OF and item.get('campaign_id') and item.get('code') != '—':   # 舊存檔（自由編輯）沒有確認流程
        if db is not None:   # 在操作的交易內：不可再開連線（會被自己的寫入鎖擋住）
            item['progress'] = round_progress(db, item, roster=roster)
        else:
            own = connect()
            try:
                item['progress'] = round_progress(own, item)
            finally:
                own.close()
    if user:
        item['actions'] = allowed_actions(item, user, version)
    return item


def legacy_item(campaign_id, version, user=None):
    """A campaign archived before the workflow: status follows its latest version."""
    status = 'approved' if version['confirmedBy'] else 'in_design'
    item = {'campaign_id': campaign_id, 'code': '—', 'name': version['name'], 'start': version['start'], 'end': version['end'],
            'stores': version['stores'], 'product_count': version['products'], 'status': status, 'priority': 'normal',
            'due_date': None, 'note': '', 'created_by': version['savedBy'], 'created_by_name': version['savedBy'] or '—',
            'created_at': version['savedAt'], 'assignee': version['savedBy'] or None, 'assignee_name': version['savedBy'] or None,
            'submitted_by': None, 'submitted_by_name': None, 'confirmed_by': version['confirmedBy'],
            'confirmed_by_name': version['confirmedBy'], 'confirmed_at': version['savedAt'] if version['confirmedBy'] else None,
            'updated_at': version['savedAt']}
    item = row_dict(item, version, user)
    item['legacy'] = True
    return item


def unchanged_since_review(item, version):
    """待修改 but the poster is still the version the reviewer asked to change."""
    # Compared by content: regenerating the same preview is not a change.
    # 第一、二輪：更換了活動表或收到修改意見，海報內容仍與當時相同（未按要求修改）。
    return (item['status'] in ('in_design', 'revising') and bool(item.get('changes_digest')) and bool(version)
            and version.get('contentDigest') == item['changes_digest'])


def final_approver_of(item):
    """The designated final approver (市場部); None: any 市場部主管 confirms."""
    return item.get('final_approver') or None


def is_owner(item, user):
    """The 採購 who submitted the sheet (any 採購 for campaigns adopted from before the workflow), or an admin."""
    p = set(user['permissions'])
    return 'admin' in p or ('submit' in p and (item['created_by'] == user['username'] or bool(item.get('adopted'))))


def is_final_approver(item, user):
    """最終確認：指定的最終審批人（市場部），未指定時由市場部主管確認。"""
    p = set(user['permissions'])
    if 'admin' in p:
        return True
    if item.get('final_approver'):
        return bool({'edit', 'submit'} & p) and item['final_approver'] == user['username']
    return is_mkt_supervisor(user)


class Rule(NamedTuple):
    """流程表的一行。statuses：在哪些狀態可做；when：此人現在可否做（頁面按此顯示按鈕，含權限、輪到此步、有海報預覽…）；
    who：不在 when 時，此人是否「本來有權做這類操作」（是 → 409 狀態不對；否 → 403 沒有權限）。"""
    statuses: tuple
    when: Callable
    who: Callable
    text: str


IN_ROUNDS = ('in_design', 'revising', 'pur_review')
_edit = lambda c: 'edit' in c.p
_owner = lambda c: c.owner
_always = lambda c: True
# 流程表：每個操作的規則都在這裏（頁面按 allowed_actions 顯示按鈕，act() 按 entitled 拒絕）；說明見 docs/流程說明.md。
# 次序即頁面按鈕次序。管理員可做任何操作（entitled 一律 True），但按鈕仍按 when 判斷目前可否做。
ACTION_RULES = {
    'edit': Rule(EDITABLE, _edit, _edit, '市場部編輯海報'),
    'claim': Rule(('submitted',), _edit, _edit, '市場部開始製作'),
    'assign': Rule(('submitted', 'in_design', 'revising'), _edit, _edit, '指派市場部負責人'),
    'return': Rule(('submitted', 'in_design', 'revising'), _edit, _edit, '退回採購修正活動表'),
    'review': Rule(IN_ROUNDS, lambda c: 'submit' in c.p, lambda c: 'submit' in c.p,
                   '採購進入核對（只可改文字／價錢／圖片、標記意見）'),
    # 每輪確認：由 may_confirm_stage 決定此人可否確認目前一步（組長、採購主管或市場部）。
    'confirm_round': Rule(IN_ROUNDS, lambda c: c.stage in STAGES and not c.unchanged and may_confirm_stage(c.stage, c.user, c.progress),
                          _edit, '輪到此人確認：市場部完成海報 → 組長 → 採購主管 → 市場部'),
    'send_back': Rule(IN_ROUNDS, lambda c: c.stage in ('leads', 'supervisor') and not c.unchanged and may_confirm_stage(c.stage, c.user, c.progress),
                      lambda c: is_purchase_lead(c.user) or is_pur_supervisor(c.user), '組長／採購主管寫意見退回買手修改'),
    'confirm_buyer': Rule(IN_ROUNDS, lambda c: bool(c.progress) and bool({'submit', 'admin'} & c.p) and not c.unchanged and c.stage != 'design'
                          and not buyer_confirmed(c.progress, c.user) and not lead_or_supervisor(c.user),
                          _edit, '買手確認（只作記錄；市場部完成海報後；組長／主管不可代買手）'),
    'final_approve': Rule(('final_review',), lambda c: is_final_approver(c.item, c.user), lambda c: is_final_approver(c.item, c.user),
                          '市場部主管（或指定的最終審批人）最終確認'),
    'final_reject': Rule(('final_review',), lambda c: is_final_approver(c.item, c.user), lambda c: is_final_approver(c.item, c.user),
                         '最終審批要求修改（退回第二輪）'),
    'set_final': Rule(('submitted', 'in_design', 'revising', 'pur_review'), _owner, _owner, '提交人指定最終審批人及審批截止'),
    'reopen': Rule(('approved',), lambda c: 'edit' in c.p or c.owner, lambda c: 'edit' in c.p or c.owner, '重新開啟已批核的海報'),
    'export': Rule(('approved',), lambda c: 'print' in c.p and c.has_poster, lambda c: 'print' in c.p, '匯出印刷檔'),
    # 採購只可在市場部開始製作前（或被退回後）更換活動表；海報已在製作時須由市場部退回，再重新提交。
    'resubmit': Rule(('returned', 'submitted', *IN_ROUNDS), lambda c: c.owner and (c.status in ('returned', 'submitted') or not c.has_poster),
                     _owner, '提交人更換活動表'),
    'cancel': Rule(('submitted', 'returned', *IN_ROUNDS), _owner, _owner, '提交人取消申請'),
}


def rule_context(item, user, version):
    progress = item.get('progress')
    return SimpleNamespace(item=item, user=user, p=set(user['permissions']), status=item['status'], owner=is_owner(item, user),
                           progress=progress, stage=(progress or {}).get('current'), has_poster=bool(version and version['hasPoster']),
                           # 活動表已更換或有修改意見、海報尚未按此修改：不可確認（舊海報不能進入批核）。
                           unchanged=unchanged_since_review(item, version) or bool(item.get('sheet_pending')))


def allowed_actions(item, user, version):
    """Actions this user may take now, for the page to offer (the server checks again on use)：按流程表 ACTION_RULES。"""
    c = rule_context(item, user, version)
    return [action for action, rule in ACTION_RULES.items() if c.status in rule.statuses and rule.when(c)]


def enforce_deadlines(db=None):
    """At the review deadline the POP is locked and handed to the final approver (only once a preview exists)."""
    own = db is None
    db = db or connect()
    moved = []
    try:
        stamp = datetime.now(timezone.utc)
        due = [r for r in db.execute("SELECT * FROM workflow WHERE lock_at IS NOT NULL AND status IN ('in_design','revising','pur_review')")
               if parse_moment(r['lock_at']) <= stamp]
        if not due:
            return moved
        versions = latest_versions([r['campaign_id'] for r in due])
        with db:
            db.execute('BEGIN IMMEDIATE')
            for r in due:
                version = versions.get(r['campaign_id'])
                current = db.execute('SELECT status, lock_at FROM workflow WHERE campaign_id=?', (r['campaign_id'],)).fetchone()
                # Re-check inside the lock: the deadline may have been moved or the item acted on meanwhile.
                if (not version or not version['hasPoster'] or current['status'] != r['status'] or not current['lock_at']
                        or parse_moment(current['lock_at']) > stamp):
                    continue
                # 海報尚未按（新）活動表修改，或活動日期／門店與任務不同：到期亦不鎖定（否則舊海報會被鎖死、不能再改）。
                if r['sheet_pending'] or campaign_mismatch(r, latest_project(r['campaign_id'])):
                    continue
                # 由 A2 選出的 A3：排版改動了已核對的商品內容（與「完成排版」相同的檢查）時不鎖定，否則會跳過核對直接交最終確認。
                if r['derived_from'] and sheet_mismatch(r['campaign_id'], db=db):
                    continue
                db.execute('UPDATE workflow SET status=?,updated_at=? WHERE campaign_id=?', ('final_review', now(), r['campaign_id']))
                event(db, r['campaign_id'], SYSTEM, 'auto_lock', r['status'], 'final_review', '已到審批截止時間，海報已鎖定不能再修改', version['sequence'])
                moved.append(r['campaign_id'])
    finally:
        if own:
            db.close()
    for campaign_id in moved:
        announce(campaign_id, 'final_review')
    return moved


def list_items(user, tab='processing', query=''):
    enforce_deadlines()
    db = connect()
    try:
        rows = {r['campaign_id']: r for r in db.execute('SELECT * FROM workflow')}
    finally:
        db.close()
    versions = latest_versions()
    items = [row_dict(r, versions.get(cid), user) for cid, r in rows.items()]
    items += [legacy_item(cid, v, user) for cid, v in versions.items() if cid not in rows]
    counts = {name: sum(i['status'] in statuses for i in items) for name, statuses in TABS.items()}
    wanted = TABS.get(tab, TABS['processing'])
    items = [i for i in items if i['status'] in wanted]
    if query:
        q = query.casefold()
        items = [i for i in items if any(q in str(i.get(k) or '').casefold()
                                         for k in ('code', 'pop_code', 'name', 'stores', 'created_by_name', 'assignee_name', 'statusName'))]
    # 各分頁一律按建立時間倒序排列（最新建立的在最頂）。
    items.sort(key=lambda i: (i['created_at'] or '', i['code'] or ''), reverse=True)
    return {'items': items, 'counts': counts, 'statusNames': STATUS_NAMES}


# ── 採購核對：逐件簽名、海報上的意見、文字／價錢修改記錄 ─────────────────────────────

def latest_project(campaign_id):
    db = archive_db()
    try:
        row = db.execute('SELECT snapshot FROM versions WHERE campaign_id=? ORDER BY sequence DESC LIMIT 1', (campaign_id,)).fetchone()
    finally:
        db.close()
    try:
        return json.loads(row['snapshot']) if row else None
    except ValueError:
        return None


def poster_codes(project, node):
    """此商品卡在海報上代表的貨號（每張圖的付印貨號、卡片及組合編號）。"""
    try:
        from .deliverables import picture_code
    except ImportError:
        from deliverables import picture_code
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    pictures = node.get('pictures') or [{'productId': node.get('productId')}]
    codes = {picture_code(node, p, assets.get(p.get('productId')) or {}) for p in pictures if isinstance(p, dict)}
    codes |= {str(c) for c in [node.get('sku'), *(node.get('groupCodes') or [])] if c}
    return {c.strip() for c in codes if c and str(c).strip()}


def same_text(a, b):
    return ' '.join(str(a or '').split()) == ' '.join(str(b or '').split())


def money_value(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return str(value).strip()


def same_money(a, b):
    try:
        return float(a) == float(b)
    except (TypeError, ValueError):
        return same_text(a, b)


def printed_codes(project, node):
    """海報上此商品卡每張圖付印的貨號（與最終 Excel 相同）。"""
    try:
        from .deliverables import picture_code
    except ImportError:
        from deliverables import picture_code
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    pictures = node.get('pictures') or [{'productId': node.get('productId')}]
    return [c for c in (picture_code(node, p, assets.get(p.get('productId')) or {}) for p in pictures if isinstance(p, dict)) if c]


def price_owners(project, node):
    """兩件各自售價時（第一件售價的貨號, 第二件售價的貨號）；與前端 secondPicture 相同的判斷，認不出時 None。"""
    try:
        from .deliverables import picture_code, second_picture
    except ImportError:
        from deliverables import picture_code, second_picture
    pics = [p for p in node.get('pictures') or [] if isinstance(p, dict)]
    second = second_picture(node, pics)
    main = next((p for p in pics if p is not second), None)
    if not node.get('price2') or not second or not main:
        return None
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    codes = tuple(picture_code(node, p, assets.get(p.get('productId')) or {}) for p in (main, second))
    return codes if all(codes) and codes[0] != codes[1] else None


def brand_matches(node, brand):
    """品牌欄相同，或品牌欄留空而名稱以該品牌開頭（海報按名稱自動拆出品牌）。"""
    if same_text(node.get('brand'), brand):
        return True
    return not str(node.get('brand') or '').strip() and ' '.join(str(node.get('name') or '').split()).startswith(' '.join(str(brand).split()))


def shown_origin(node):
    """海報實際採用的產地（與最終 Excel 相同）：選了國旗＝國旗；否則為背後記下的活動表產地。回傳 (國旗代碼, 名稱)。"""
    if node.get('origin') or node.get('originName'):
        return node.get('origin') or '', node.get('originName') or ''
    return node.get('originSuggested') or '', node.get('originSuggestedName') or ''


def origin_matches(node, origin):
    """活動表的產地與海報採用的產地是同一個國家（按國旗代碼比較：法国／法國／France 相同）。
    選了國旗後只看國旗（背後記下的舊產地不算）；非酒類未選國旗時看記下的建議產地。認不出的產地文字才按原文比較。"""
    code, name = shown_origin(node)
    wanted = find_flag(origin)
    if wanted:
        return wanted in {find_flag(code), find_flag(name)} - {None}
    return bool(name) and str(origin).strip().casefold() == name.strip().casefold()


def node_item_ids(project, node):
    """此商品卡每張圖在圖片庫的 Item_ID。"""
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    return {str((assets.get(p.get('productId')) or {}).get('externalId') or '').strip()
            for p in (node.get('pictures') or [{'productId': node.get('productId')}]) if isinstance(p, dict)} - {''}


def row_item_ids(project, node, row):
    """活動表此行的 Item_ID 應對應的圖的 Item_ID：只看印主貨號（code）的那張圖；同一格另一件（例如 B2）的圖用了 123 不算。
    此行沒有貨號，或海報上沒有圖印此貨號時，看整格的圖。"""
    try:
        from .deliverables import picture_code
    except ImportError:
        from deliverables import picture_code
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    pictures = [p for p in node.get('pictures') or [{'productId': node.get('productId')}] if isinstance(p, dict)]
    code = str(row.get('sku') or row.get('code') or '').strip()
    own = [p for p in pictures if same_code(picture_code(node, p, assets.get(p.get('productId')) or {}), code)]
    return {str((assets.get(p.get('productId')) or {}).get('externalId') or '').strip() for p in own or pictures} - {''}


ITEM_ID_KEYS = (('code', 'productid'), ('code2', 'productid2'), ('code3', 'productid3'), ('code4', 'productid4'))


def item_id_problems(project, node, row):
    """活動表每件（主貨號及 code2–code4）指定的 Item_ID 與印該貨號那張圖不同：[(貨號, 海報的 Item_ID, 活動表的 Item_ID)]。"""
    found = []
    for code_key, id_key in ITEM_ID_KEYS:
        wanted = str(row.get(id_key) or '').strip()
        if not wanted:
            continue
        code = str((row.get('sku') or row.get('code')) if code_key == 'code' else row.get(code_key) or '').strip()
        have = row_item_ids(project, node, {'code': code})
        if wanted not in have:
            found.append((code, sorted(have), wanted))
    return found


def match_sheet_rows(project, rows, cols=()):
    """活動表每行 → 海報上一張不同的商品卡（先貨號及名稱完全相同，餘下才按名稱包含）；回傳 (matched {行序: 卡}, 商品卡清單)。"""
    goods = [n for n in project.get('nodes', []) if isinstance(n, dict) and n.get('type') == 'product']
    # 每行活動表對應海報上一張不同的商品卡：先全部按貨號及名稱完全相同配對，餘下的才按名稱包含（只在未被配對的卡中找），
    # 避免「米」先借用了「米紙」的卡。
    claimed, matched = set(), {}
    # 貨號不分大小寫（與匯入時 POS 配對相同：表上 abc、POS 為 ABC 是同一件）。
    code_of = lambda r: code_key(r.get('sku') or r.get('code'))
    name_of = lambda value: ' '.join(str(value or '').split())
    free = lambda: [n for n in goods if id(n) not in claimed]
    # 活動表可以只填 Item_ID（商品名稱及貨號留空）：按海報商品圖的圖片庫 Item_ID 配對。
    item_ids = lambda n: node_item_ids(project, n)
    # 有貨號或 Item_ID 的行先配對，只填名稱的行才在餘下的卡中找：否則同名商品的配對結果會隨畫布次序改變
    # （只填「餅乾」的行先借走了 Item_ID 指定的「餅乾」卡）。
    identified = lambda r: bool(code_of(r) or str(r.get('productid') or '').strip())
    # 只填名稱的同名商品（例如甲牌、乙牌「餅乾」，或 100g $10 及 200g $20）：在所有可配的行與卡中，每次先配內容
    # 差異最少的一對（品牌、規格、價錢、件數、原價、刪除線、產地、角標、品類…），配對不隨畫布次序改變；差異相同的卡內容一樣，配哪張都不影響核對。
    prices = lambda x: sorted((money_value(v) for v in (x.get('price'), x.get('price2')) if v), key=lambda v: (isinstance(v, str), v))
    # 與 sheet_mismatch 相同的規則：活動表有此欄而留空＝海報亦不應有（例如一件品牌留空、另一件「甲牌」）。
    given = lambda r, key: key in cols or bool(r.get(key))
    def differences(n, r):
        return sum((not brand_matches(n, r['brand']) if r.get('brand') else 'brand' in cols and bool(str(n.get('brand') or '').strip()),
                    given(r, 'spec') and not same_text(n.get('spec'), r.get('spec')),
                    prices(n) != prices(r),
                    bool(r.get('quantity')) and str(n.get('quantity') or 1) != str(r['quantity']),
                    *(given(r, key) and not (same_money(r.get(key), n.get(key)) or not r.get(key) and not n.get(key))
                      for key in ('originalPrice', 'originalPriceMax', 'originalPrice2')),
                    ('originalStrike' in cols or 'originalStrike' in r) and bool(n.get('originalStrike')) != bool(r.get('originalStrike')),
                    not origin_matches(n, r['origin']) if r.get('origin') else 'origin' in cols and any(shown_origin(n)),
                    given(r, 'badge') and str(n.get('badge') or '') != str(r.get('badge') or ''),
                    given(r, 'category') and not same_text(n.get('category'), r.get('category')),
                    bool(r.get('averageRounding')) and (n.get('averageRounding') or 'tenth') != r['averageRounding'],
                    bool(r.get('pictureLayout')) and n.get('pictureLayout') != r['pictureLayout']))
    # 有貨號或 Item_ID 的行：同一貨號可同時是單品格及組合格（單品 B2、組合 R1+B2）。在所有可配的行與卡中每次先配
    # 貨號最吻合的一對（卡的貨號與此行 code–code4 完全相同優先，多出或缺少的貨號越少越好），再看主貨號及名稱
    # （R1+B2「米附贈豆」與 B2+R1「豆附贈米」貨號集合相同），最後按內容差異，配對不隨畫布次序改變。
    row_codes = lambda r: code_keys(r.get(k) for k in ('sku', 'code', 'code2', 'code3', 'code4'))
    card_codes = {id(n): code_keys(poster_codes(project, n)) for n in goods}

    # 主貨號只在兩件各自售價時可靠（第一件售價的貨號）；其他組合的圖片次序只是疊放層級，排版時可隨意調換，不可當作主次。
    main_codes = {id(n): code_key((price_owners(project, n) or ('',))[0]) for n in goods}
    while True:
        pairs = []
        for i, r in enumerate(rows):
            if i in matched or not identified(r):
                continue
            code, item = code_of(r), str(r.get('productid') or '').strip()
            for g, n in enumerate(goods):
                if id(n) in claimed or not (code in card_codes[id(n)] if code else item in item_ids(n)):
                    continue
                # 同一貨號兩行以 Item_ID 區分（例如兩款都是 ABC，圖片庫 101／202；或組合的第二件 202／303）：
                # 每件（Item_ID–Item_ID4）吻合越多越優先，配對不隨畫布次序改變。
                pairs.append((len(card_codes[id(n)] ^ row_codes(r)) if code else 0,
                              len(item_id_problems(project, n, r)),
                              bool(code and main_codes[id(n)]) and main_codes[id(n)] != code,
                              bool(r.get('name')) and not same_text(n.get('name'), r['name']), differences(n, r), i, g))
        if not pairs:
            break
        *_, i, g = min(pairs)
        matched[i] = goods[g]
        claimed.add(id(goods[g]))
    for exact in (True, False):
        while True:
            pairs = [(differences(n, r), i, g) for i, r in enumerate(rows) if i not in matched and not identified(r)
                     for g, n in enumerate(goods) if id(n) not in claimed
                     for name in [name_of(r.get('name'))]
                     if (name_of(n.get('name')) == name if exact else name and name in name_of(n.get('name')))]
            if not pairs:
                break
            _, i, g = min(pairs)
            matched[i] = goods[g]
            claimed.add(id(goods[g]))
    return matched, goods


def sheet_compare(campaign_id):
    """商品表對照活動表：每行活動表及配對到的商品卡（nodeId），及海報上多出的商品；頁面按此逐格標示差異。"""
    db = connect()
    try:
        sheet = db.execute('SELECT * FROM workflow_sheets WHERE campaign_id=?', (campaign_id,)).fetchone()
    finally:
        db.close()
    project = latest_project(campaign_id)
    if not sheet or not project:
        return {'campaign': None, 'rows': [], 'extras': []}
    try:
        parsed = parse_campaign(bytes(sheet['data']), sheet['kind'], 200, picture_ids=True)
        rows, columns = parsed['rows'], parsed.get('columns') or []
    except HTTPException:
        rows, columns = [], []
    matched, goods = match_sheet_rows(project, rows, set(columns))
    claimed = {id(n) for n in matched.values()}
    first = rows[0] if rows else {}
    keep = ('row', 'name', 'brand', 'spec', 'price', 'price2', 'quantity', 'originalPrice', 'originalPriceMax', 'originalPrice2', 'origin',
            'code2', 'code3', 'code4', 'averageRounding', 'badge', 'originalStrike', 'category', 'pictureLayout', 'productid')
    return {'campaign': {'name': first.get('campaign', ''), 'start': first.get('start', ''), 'end': first.get('end', ''), 'stores': first.get('stores', '')} if rows else None,
            'rows': [{**{k: r.get(k) for k in keep}, 'code': str(r.get('sku') or r.get('code') or ''),
                      'nodeId': matched[i].get('id') if i in matched else None,
                      # 海報上此卡用的圖片庫 Item_ID：活動表指定了 Item_ID 時，頁面按此標示換錯圖（貨號相同亦要提醒）
                      'itemIdIssues': [f"{c or '商品圖片'}：海報為 {'、'.join(h) or '（不是圖片庫商品）'}，活動表為 {w}"
                                       for c, h, w in item_id_problems(project, matched[i], r)] if i in matched else []}
                     for i, r in enumerate(rows)],
            'extras': [n.get('id') for n in goods if id(n) not in claimed], 'columns': columns}


def sheet_mismatch(campaign_id, project=None, db=None):
    """海報與任務目前的活動表哪裏對不上（活動名稱、日期、門店；每件商品按貨號或名稱找，價錢須相同）。
    只在更換活動表後用來判斷海報是否已按新表修改。"""
    project = project if project is not None else latest_project(campaign_id)
    own = db is None
    db = db or connect()
    try:
        sheet = db.execute('SELECT * FROM workflow_sheets WHERE campaign_id=?', (campaign_id,)).fetchone()
        derived = db.execute('SELECT derived_from, derive_images, created_at, product_count, derive_key FROM workflow WHERE campaign_id=?',
                             (campaign_id,)).fetchone()
        is_a3 = bool(derived and derived['derived_from'])
        picture_problems = derived_picture_problems(campaign_id, derived, project, sheet, db) if is_a3 and project else []
        if own:
            db.commit()
    finally:
        if own:
            db.close()
    if not sheet:
        return ['缺少 A3 已核對活動表'] if is_a3 else []
    if not project:
        return ['海報尚未保存']
    try:
        parsed = parse_campaign(bytes(sheet['data']), sheet['kind'], 200, picture_ids=True)
        rows, cols = parsed['rows'], set(parsed.get('columns') or [])
    except HTTPException:
        rows = []
    if not rows or (is_a3 and parsed.get('errors')):
        return picture_problems + ['無法讀取完整的 A3 已核對活動表'] if is_a3 else []
    problems, c, first = [], project.get('campaign') or {}, rows[0]
    for key, sheet_key, label in (('name', 'campaign', '活動名稱'), ('start', 'start', '開始日期'), ('end', 'end', '結束日期'), ('stores', 'stores', '適用門店')):
        if first.get(sheet_key) and not same_text(c.get(key), first.get(sheet_key)):
            problems.append(f"{label}：海報為「{c.get(key) or '（空）'}」，活動表為「{first.get(sheet_key)}」")
    matched, goods = match_sheet_rows(project, rows, cols)
    claimed = {id(n) for n in matched.values()}
    code_of = lambda r: str(r.get('sku') or r.get('code') or '').strip()
    for i, r in enumerate(rows):
        code = code_of(r)
        label = f"{r.get('name') or code or ('Item_ID ' + str(r.get('productid') or '')).strip()}" + (f'（{code}）' if code and r.get('name') else '')
        node = matched.get(i)
        if not node:
            problems.append(f'海報上沒有活動表商品「{label}」')
            continue
        # 活動表指定了 Item_ID：海報的商品圖須是該圖片庫商品（按貨號配對時，換錯圖而保留付印貨號亦要提醒）。
        for code_shown, have, wanted_item in item_id_problems(project, node, r):
            problems.append(f"「{label}」商品圖片 Item_ID{f'（{code_shown}）' if code_shown and code_shown != code else ''}："
                            f"海報為 {'、'.join(have) or '（不是圖片庫商品）'}，活動表為 {wanted_item}")
        # 印出來的名稱須相同（按貨號或「名稱包含」配對亦要比較，例如「米」不可印成「大米」、同一貨號不可印成另一個名稱）。
        if r.get('name') and not same_text(node.get('name'), r['name']):
            problems.append(f"「{label}」名稱：海報為「{node.get('name') or '（空）'}」，活動表為「{r['name']}」")
        # 價錢：活動表只有一個價錢時，海報不可有第二件售價（不可用第二件頂替）；有兩個時兩個都要相同。
        order = lambda v: (isinstance(v, str), v)
        want = sorted((money_value(v) for v in (r.get('price'), r.get('price2')) if v), key=order)
        have = sorted((money_value(v) for v in (node.get('price'), node.get('price2')) if v), key=order)
        if want != have:
            shown = lambda values: '–'.join(f'${v:g}' if isinstance(v, float) else f'${v}' for v in values) or '（空）'
            problems.append(f"「{label}」價錢：海報為 {shown(have)}，活動表為 {shown(want)}")
        # 兩件各自售價：兩個價錢相同之外，每個價錢亦要屬於同一件商品（不可把兩件的售價對調）。
        owners = price_owners(project, node) if r.get('price2') else None
        sheet_owners = (code_of(r), str(r.get('code2') or '').strip())
        fold = lambda codes: tuple(code_key(c) for c in codes)
        paired = owners and len(set(fold(owners))) == 2 and set(fold(owners)) == set(fold(sheet_owners))
        if paired and want == have:
            poster_prices = dict(zip(fold(owners), (node.get('price'), node.get('price2'))))
            sheet_prices = dict(zip(fold(sheet_owners), (r.get('price'), r.get('price2'))))
            if not all(same_money(poster_prices[c], sheet_prices[c]) for c in fold(sheet_owners)):
                shown = lambda prices: '、'.join(f'{c} ${prices[code_key(c)]}' for c in sheet_owners)
                problems.append(f"「{label}」兩件售價對調：海報為 {shown(poster_prices)}，活動表為 {shown(sheet_prices)}")
        if r.get('quantity') and str(node.get('quantity') or 1) != str(r['quantity']):
            problems.append(f"「{label}」優惠件數：海報為 {node.get('quantity') or 1} 件，活動表為 {r['quantity']} 件")
        # 活動表有此欄而留空＝海報亦不應有（例如新表拿掉原價、規格、產地、角標），不可沿用舊海報的值。
        given = lambda key: key in cols or bool(r.get(key))
        if given('spec') and not same_text(node.get('spec'), r.get('spec')):
            problems.append(f"「{label}」規格：海報為「{node.get('spec') or '（空）'}」，活動表為「{r.get('spec') or '（空）'}」")
        # 品牌、原價、產地亦須相同（最終 Excel 及海報上都會印出）。
        if r.get('brand') and not brand_matches(node, r['brand']) or 'brand' in cols and not r.get('brand') and str(node.get('brand') or '').strip():
            problems.append(f"「{label}」品牌：海報為「{node.get('brand') or '（空）'}」，活動表為「{r.get('brand') or '（空）'}」")
        reverse_originals = paired and r.get('originalPrice2') and fold(owners) != fold(sheet_owners)
        original_keys = {'originalPrice': 'originalPrice2', 'originalPrice2': 'originalPrice'} if reverse_originals else {}
        for key, title in (('originalPrice', '原價'), ('originalPriceMax', '原價上限'), ('originalPrice2', '第二件原價')):
            actual = node.get(original_keys.get(key, key))
            if given(key) and not (same_money(r.get(key), actual) or not r.get(key) and not actual):
                problems.append(f"「{label}」{title}：海報為 {('$' + str(actual)) if actual else '（空）'}，活動表為 {('$' + str(r.get(key))) if r.get(key) else '（空）'}")
        if 'originalStrike' in cols and (node.get('originalPrice') or r.get('originalPrice')) and bool(node.get('originalStrike')) != bool(r.get('originalStrike')):
            problems.append(f"「{label}」原價刪除線：海報為「{'是' if node.get('originalStrike') else '否'}」，活動表為「{'是' if r.get('originalStrike') else '否'}」")
        # 貨號：活動表每件（第一至第四件）都要印在海報上（最終 Excel 每張圖的貨號）。
        wanted = sorted({str(r.get(k) or '').strip() for k in ('sku', 'code2', 'code3', 'code4')} - {''}) or ([code] if code else [])
        printed = printed_codes(project, node)
        # 活動表有貨號欄而全部留空＝海報亦不應印貨號（不可沿用舊表的貨號進入最終 Excel）。
        # 只填 Item_ID 時貨號來自該圖片庫商品，不算舊表留下的貨號。
        if sorted(code_keys(printed)) != sorted(code_keys(wanted)) if wanted else {'sku', 'code2', 'code3', 'code4'} & cols and printed and not r.get('productid'):
            problems.append(f"「{label}」貨號：海報為 {'、'.join(printed) or '（沒有）'}，活動表為 {'、'.join(wanted) or '（空）'}")
        # 平均價取整（多件優惠時影響海報上的單價）及促銷角標。
        rounding_names = {'integer': '整元', 'tenth': '一位小數', 'cent': '兩位小數'}
        expected_rounding = r.get('averageRounding') or 'tenth'   # 留空＝預設一位小數
        if given('averageRounding') and int(r.get('quantity') or 1) > 1 and (node.get('averageRounding') or 'tenth') != expected_rounding:
            problems.append(f"「{label}」平均價取整：海報為「{rounding_names.get(node.get('averageRounding') or 'tenth')}」，活動表為「{rounding_names.get(expected_rounding, expected_rounding)}」")
        if given('badge') and str(node.get('badge') or '') != str(r.get('badge') or ''):
            problems.append(f"「{label}」促銷角標：海報為「{node.get('badge') or '（沒有）'}」，活動表為「{r.get('badge') or '（沒有）'}」")
        # 品類決定由哪位買手核對：換表改了品類，海報上的商品亦要跟着改（留空＝海報亦不應有品類）。
        if given('category') and not same_text(node.get('category'), r.get('category')):
            problems.append(f"「{label}」品類：海報為「{node.get('category') or '（空）'}」，活動表為「{r.get('category') or '（空）'}」")
        # 擺法：活動表指定了（非「自動」）而同一格有兩張或以上商品圖時，海報須用同一擺法。
        if r.get('pictureLayout') and len(node.get('pictures') or []) >= 2 and node.get('pictureLayout') != r['pictureLayout']:
            problems.append(f"「{label}」擺法：海報為「{LAYOUT_NAMES.get(node.get('pictureLayout'), '自動')}」，活動表為「{LAYOUT_NAMES.get(r['pictureLayout'], r['pictureLayout'])}」")
        code, origin_name = shown_origin(node)
        if 'origin' in cols and not r.get('origin') and (code or origin_name):
            problems.append(f"「{label}」產地：海報為「{origin_name or code}」，活動表為「（空）」")
        if r.get('origin') and not origin_matches(node, r['origin']):
            problems.append(f"「{label}」產地：海報為「{origin_name or code or '（沒有）'}」，活動表為「{r['origin']}」")
    for node in goods:   # 海報上多出活動表沒有的商品（會進入付印 Excel）
        if id(node) not in claimed:
            problems.append(f"海報上多了活動表沒有的商品「{node.get('name') or '未命名商品'}」")
    return problems + picture_problems


def picture_keys(project, node, *, include_owner=True):
    """此商品卡每張圖：[付印貨號, 圖片庫 Item_ID, 圖片內容識別（存檔的 assetHash）]。
    按每張圖記下所屬商品：同一格兩件商品（R1、B2）只互換圖片亦會不同。"""
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    pictures = [p for p in node.get('pictures') or [{'productId': node.get('productId')}] if isinstance(p, dict)]
    keys = []
    for (code, identity), picture in zip(picture_images(project, node), pictures):
        product_id = picture.get('productId')
        item_id = str((assets.get(product_id) or {}).get('externalId') or '').strip()
        key = [code_key(code), item_id, identity]
        if include_owner:
            key = [node['id'], product_id if not (code or item_id) else '', *key]
        keys.append(key)
    return keys


def derive_record(project):
    """選出時已核對的每張商品圖及所屬商品。"""
    return sorted(key for n in project.get('nodes', []) if isinstance(n, dict) and n.get('type') == 'product'
                  for key in picture_keys(project, n))


A3_PAGE = (297, 420)   # A3 印刷尺寸（毫米）


def derived_layout_problems(project):
    """由 A2 選出的 A3：須用 A3 版式及 A3 紙張（不可按 A2 的 438 × 617 mm 批核及交印）。"""
    page, problems = project.get('page') or {}, []
    if project.get('template') == 'retail' and project.get('retailTheme') not in A3_THEMES:
        problems.append(f"版式為「{project.get('retailTheme') or '未設定'}」，A3 任務須用 A3 版式（至優價、會員、急凍或美酒）")
    try:
        scale = 25.4 / float(page['dpi']) if page.get('unit') == 'px' else 1
        size = (float(page.get('width')) * scale, float(page.get('height')) * scale)
    except (TypeError, ValueError, KeyError, ZeroDivisionError):
        size = None
    if page.get('unit') not in ('px', 'mm') or not size or any(abs(a - b) > 0.25 for a, b in zip(size, A3_PAGE)):
        shown = f"{page.get('width')} × {page.get('height')} {page.get('unit') or ''}".strip() if page else '未設定'
        problems.append(f'海報尺寸為 {shown}，A3 任務須為 297 × 420 mm，請套用 A3 版式後再提交')
    return problems


def derived_picture_problems(campaign_id, row, project, sheet, db):
    """按派生時的商品及原圖核對。舊記錄只有雜湊時，從派生時已存在的 A2 存檔補回對應關係。"""
    from collections import Counter
    record = json.loads(row['derive_images']) if row['derive_images'] else None
    if not record or not all(isinstance(k, list) for k in record):
        # 審批事件記錄了當時的存檔序號。即使 A2 後來改版，仍可用留存的原版本；
        # latestOnly 可能原位覆寫同一序號，因此還要檢查存檔時間。
        approval = db.execute("""SELECT version FROM workflow_events WHERE campaign_id=?
                              AND at<=? AND to_status IN ('final_review','approved') AND from_status IS NOT to_status
                              AND version IS NOT NULL ORDER BY id DESC LIMIT 1""",
                              (row['derived_from'], row['created_at'])).fetchone()
        archive = archive_db()
        try:
            query = 'SELECT snapshot, created_at FROM versions WHERE campaign_id=?'
            params = [row['derived_from']]
            if approval:
                query += ' AND sequence=?'
                params.append(approval['version'])
            parent = archive.execute(query + ' ORDER BY sequence DESC LIMIT 1', params).fetchone()
        finally:
            archive.close()
        ids = {n['id'] for n in project.get('nodes', []) if n.get('type') == 'product'}
        recovered = []
        if parent and parent['created_at'] <= row['created_at'] and len(ids) == row['product_count']:
            source = json.loads(parent['snapshot'])
            selected = [n for n in source.get('nodes', []) if n.get('type') == 'product' and n.get('id') in ids]
            subset = {**source, 'nodes': selected}
            key = row['derive_key'] or ''
            if len(selected) == len(ids) and (not key.startswith('v6:') or sheet and any(
                    derive_fingerprint(theme, sheet['data'], subset) == key for theme in A3_THEMES)):
                recovered = derive_record(subset)
        if not recovered or (record and sorted(record) != sorted(key[-1] for key in recovered)):
            return derived_layout_problems(project) + ['無法還原此舊 A3 派生時的商品圖，請取消此任務並從已核對的 A2 重新選出']
        record = recovered
        db.execute('UPDATE workflow SET derive_images=? WHERE campaign_id=?', (json.dumps(record), campaign_id))
    checked = Counter(map(tuple, record))
    goods = [n for n in project.get('nodes', []) if isinstance(n, dict) and n.get('type') == 'product']
    actual = Counter()
    problems = []
    for node in goods:
        # 舊版三欄記錄仍按原來的貨號、Item_ID 及圖檔核對。
        keys = Counter(map(tuple, picture_keys(project, node, include_owner=len(record[0]) == 5)))
        if keys - checked:
            problems.append(f"「{node.get('name') or '未命名商品'}」商品圖片與已核對的 A2 不同（換了圖片，或與另一件商品互換了圖片）")
        actual.update(keys)
    if not problems and actual != checked:
        problems.append('商品圖片與已核對的 A2 不同（有圖片被移除、重複或更換）')
    return derived_layout_problems(project) + problems


def campaign_mismatch(row, project):
    """最終確認：海報上的活動日期及門店須與任務（目前活動表）相同。"""
    if not project:
        return []
    c = project.get('campaign') or {}
    return [f"{label}：海報為「{c.get(key) or '（空）'}」，任務為「{row[key]}」"
            for key, label in (('start', '開始日期'), ('end', '結束日期'), ('stores', '適用門店')) if row[key] and not same_text(c.get(key), row[key])]


def poster_products(project):
    """Products on the poster in slot order: [{id, name, slot}].
    「只顯示圖片」的商品同樣印在海報上並列入最終 Excel／圖片包，因此一併核對（格序與 Excel 相同）。"""
    goods = [n for n in (project or {}).get('nodes', []) if isinstance(n, dict) and n.get('type') == 'product']
    return [{'id': str(n.get('id')), 'name': str(n.get('name') or '未命名商品') + ('（只顯示圖片）' if n.get('imageOnly') else ''),
             'slot': i, 'category': str(n.get('category') or '')}
            for i, n in enumerate(goods, 1)]


def unsigned_products(db, campaign_id, round_no):
    """Products not yet checked by a buyer responsible for their category (any buyer when nobody is)."""
    directory = Directory()
    signs = [dict(r) for r in db.execute('SELECT * FROM review_signoffs WHERE campaign_id=? AND round=?', (campaign_id, round_no))]
    return [p['name'] for p in poster_products(latest_project(campaign_id))
            if not any(s['node_id'] == p['id'] and directory.counts(s, p['category']) for s in signs)]


def review_info(campaign_id, round_no, user=None):
    db = connect()
    try:
        signoffs = [dict(r) for r in db.execute('SELECT * FROM review_signoffs WHERE campaign_id=? ORDER BY at', (campaign_id,))]
        comments = [dict(r) for r in db.execute('SELECT * FROM review_comments WHERE campaign_id=? ORDER BY id', (campaign_id,))]
        changes = [dict(r) for r in db.execute('SELECT * FROM review_changes WHERE campaign_id=? ORDER BY id DESC LIMIT 300', (campaign_id,))]
    finally:
        db.close()
    products = poster_products(latest_project(campaign_id))
    directory = Directory()
    for product in products:
        # 品類 → 負責買手；只有負責的買手簽名才算核對（沒有負責買手的品類任何買手均可）。
        responsible = directory.responsible(product['category'])
        product['role'] = directory.role_of(product['category'])
        product['buyers'] = [b['name'] for b in responsible]
        product['mine'] = bool(user) and (not responsible or directory.is_buyer_of(user, product['category']))
        mine = [s for s in signoffs if s['round'] == round_no and s['node_id'] == product['id']]
        product['signoffs'] = [s for s in mine if directory.counts(s, product['category'])]
        product['otherSignoffs'] = [s for s in mine if s not in product['signoffs']]
    return {'round': round_no, 'maxRounds': MAX_ROUNDS, 'products': products,
            'allSigned': bool(products) and all(p['signoffs'] for p in products),
            'signoffs': signoffs, 'comments': comments, 'changes': changes}


def review_round_of(row):
    """逐件核對記入的輪次：第一、二輪按目前一輪（與進度相同）；舊流程「待採購審核」按已提交的輪次。"""
    if row['status'] in ('in_design', 'revising'):
        return ROUND_OF[row['status']]
    return row['review_round'] or 0


def reviewing_row(db, campaign_id, user):
    row = db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
    if not row:
        raise HTTPException(404, '找不到此海報申請')
    if row['status'] not in ('in_design', 'revising', 'pur_review'):
        raise HTTPException(409, f"目前狀態「{STATUS_NAMES[row['status']]}」不在採購核對中")
    if not {'submit', 'admin'} & set(user['permissions']):
        raise HTTPException(403, '只有採購可以核對海報')
    return row


def sign_product(user, campaign_id, node_id, signed=True, seen=None, expected_round=None):
    """A buyer ticks a product as checked (or withdraws the tick) in the current round."""
    # 首次使用時買手名單會在同一資料庫建表，須在取得寫入鎖前完成。
    directory = Directory()
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            row = reviewing_row(db, campaign_id, user)
            project = latest_project(campaign_id)
            if expected_round is not None and expected_round != review_round_of(row):
                raise HTTPException(409, '核對輪次已變更，請載入最新海報再核對')
            if seen is not None and (not project or seen != content_fingerprint(project)):
                raise HTTPException(409, {'code': 'content_changed', 'message': '海報內容已變更，請載入最新海報再核對商品'})
            product = next((p for p in poster_products(project) if p['id'] == node_id), None)
            if not product:
                raise HTTPException(404, '海報上沒有此商品')
            # 採購組長及採購主管可核對任何品類（簽名照樣記錄；計入「已核對」仍以負責買手為準）。
            if signed and directory.responsible(product['category']) and not directory.is_buyer_of(user, product['category']) \
                    and not (is_purchase_lead(user) or is_pur_supervisor(user)):
                names = '、'.join(b['name'] for b in directory.responsible(product['category']))
                raise HTTPException(403, f"此商品屬「{product['category']}」，由 {names} 核對")
            round_no = review_round_of(row)
            if signed:
                db.execute('INSERT OR REPLACE INTO review_signoffs VALUES(?,?,?,?,?,?)',
                           (campaign_id, round_no, node_id, user['username'], user['name'], now()))
            else:
                db.execute('DELETE FROM review_signoffs WHERE campaign_id=? AND round=? AND node_id=? AND username=?',
                           (campaign_id, round_no, node_id, user['username']))
    finally:
        db.close()
    return review_info(campaign_id, round_no)


def add_comment(user, campaign_id, x, y, text, node_id=None):
    """An opinion pinned at a point on the poster (採購 during review; 市場部 may reply on the poster too)."""
    text = (text or '').strip()
    if not 1 <= len(text) <= 500:
        raise HTTPException(422, '意見須為 1–500 字')
    if not all(isinstance(v, (int, float)) and 0 <= v <= 1 for v in (x, y)):
        raise HTTPException(422, '意見位置不正確')
    if not {'submit', 'edit', 'admin'} & set(user['permissions']):
        raise HTTPException(403, '只有採購或市場部可以標記意見')
    db = connect()
    try:
        with db:
            row = db.execute('SELECT status,review_round FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
            if not row:
                raise HTTPException(404, '找不到此海報申請')
            if row['status'] in ('approved', 'cancelled'):
                raise HTTPException(409, '海報已完成或取消，不能再標記意見')
            cursor = db.execute('INSERT INTO review_comments(campaign_id,round,x,y,node_id,text,author,author_name,at) VALUES(?,?,?,?,?,?,?,?,?)',
                                (campaign_id, row['review_round'] or 0, float(x), float(y), (node_id or None) and str(node_id)[:80], text,
                                 user['username'], user['name'], now()))
            comment_id = cursor.lastrowid
    finally:
        db.close()
    return {'id': comment_id}


def resolve_comment(user, campaign_id, comment_id, resolved=True):
    if not {'submit', 'edit', 'admin'} & set(user['permissions']):
        raise HTTPException(403, '沒有權限')
    db = connect()
    try:
        with db:
            values = (user['username'], user['name'], now()) if resolved else (None, None, None)
            changed = db.execute('UPDATE review_comments SET resolved_by=?,resolved_by_name=?,resolved_at=? WHERE id=? AND campaign_id=?',
                                 (*values, comment_id, campaign_id)).rowcount
            if not changed:
                raise HTTPException(404, '找不到此意見')
    finally:
        db.close()
    return {'ok': True}


# 採購核對模式只可改文字、價錢及更換商品圖片；版面（位置、大小、版式、底圖、尺寸）不可改。
LAYOUT_KEYS = ('template', 'retailTheme', 'retailRows', 'retailRowHeights', 'page', 'canvasSpace', 'background', 'backgroundPlacement',
               'backgroundFit', 'retailHeader', 'retailHeaderCustom', 'retailBackground', 'posterReuse', 'posterReuseStash', 'campaign')
REVIEW_FIELDS = {'name': '商品名稱', 'brand': '品牌', 'spec': '規格', 'price': '優惠總價', 'quantity': '優惠件數', 'originalPrice': '原價',
                 'originalPriceMax': '原價上限', 'price2': '第二件售價', 'originalPrice2': '第二件原價', 'text': '文字', 'origin': '產地國旗',
                 'originSuggestedName': '產地（不顯示國旗）', 'category': '品類', 'badge': '促銷角標', 'averageRounding': '平均價取整', 'originalStrike': '原價刪除線'}
# 記錄時按海報實際效果比較及顯示：平均價取整留空＝一位小數，刪除線為是／否（沒有設定＝否）。
REVIEW_SHOWN = {'averageRounding': lambda v: {'integer': '整元', 'tenth': '一位小數', 'cent': '兩位小數'}.get(v or 'tenth', str(v)),
                'originalStrike': lambda v: '是' if v else '否'}


def review_violation(old, new):
    """Why a 採購 review save changes more than text, prices and pictures (None when it only changes those)."""
    if not old:
        return '海報尚未保存，不能核對'
    for key in LAYOUT_KEYS:
        if old.get(key) != new.get(key):
            return '採購核對只可修改文字、價錢及商品圖片，不能更改版面、尺寸或活動資料'
    before, after = old.get('nodes') or [], new.get('nodes') or []
    # 採購可刪除商品（不可新增，也不可刪除商品以外的元素或重新排列；換成另一件商品用「更換商品」）：原有元素須按原次序保留。
    kept = {n.get('id') for n in after}
    old_nodes = {n.get('id'): n for n in before}
    if [n.get('id') for n in before if n.get('id') in kept] != [n.get('id') for n in after if n.get('id') in old_nodes]:
        return '採購核對不能重新排列商品'
    if any(n.get('type') != 'product' for n in before if n.get('id') not in kept):
        return '採購核對只可刪除商品，不能刪除文字或其他元素'
    if any(n.get('id') not in old_nodes for n in after):
        return '採購核對不能新增商品或元素；要換成另一件商品，請在商品面板按「更換商品」'
    # 刪除了商品：頁面會自動重新排列所有商品，商品的位置及大小可隨之改變（其他元素仍不可移動）。
    rearranged = {n.get('id') for n in before if n.get('type') == 'product'} != {n.get('id') for n in after if n.get('type') == 'product'}
    for b in after:
        a = old_nodes.get(b.get('id'))
        if a is None or rearranged and b.get('type') == 'product':
            continue
        if a.get('type') != b.get('type') or any(abs(float(a.get(k) or 0) - float(b.get(k) or 0)) > .5 for k in ('x', 'y', 'w', 'h')):
            return '採購核對不能移動或縮放商品及元素'
    return None


def picture_names(project, node):
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    pictures = node.get('pictures') or [{'productId': node.get('productId')}]
    return '、'.join(str((assets.get(p.get('productId')) or {}).get('filename') or (assets.get(p.get('productId')) or {}).get('name') or '?') for p in pictures)


def image_identity(value):
    """圖片內容的識別：存檔引用的 assetHash；頁面送來的內嵌圖片按內容計（與存檔時的 hash 相同）。"""
    import hashlib
    if isinstance(value, dict) and value.get('assetHash'):
        return str(value['assetHash'])
    match = re.fullmatch(r'data:image/[\w.+-]+;base64,([A-Za-z0-9+/=\r\n]+)', value) if isinstance(value, str) else None
    if match:
        try:
            return hashlib.sha256(base64.b64decode(match[1])).hexdigest()
        except ValueError:
            pass
    return json.dumps(value, sort_keys=True)


def picture_images(project, node):
    """每張圖：(付印貨號, 圖片內容識別)，按圖片次序。"""
    try:
        from .deliverables import picture_code
    except ImportError:
        from deliverables import picture_code
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    pictures = node.get('pictures') or [{'productId': node.get('productId')}]
    return [(picture_code(node, p, assets.get(p.get('productId')) or {}), image_identity((assets.get(p.get('productId')) or {}).get('imageUrl')))
            for p in pictures if isinstance(p, dict)]


def picture_codes(project, node):
    """付印貨號（與最終 Excel 相同算法），每張圖一個。"""
    try:
        from .deliverables import picture_code
    except ImportError:
        from deliverables import picture_code
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    pictures = node.get('pictures') or [{'productId': node.get('productId')}]
    return '、'.join(picture_code(node, p, assets.get(p.get('productId')) or {}) or '（無）' for p in pictures if isinstance(p, dict))


def review_changes_between(old, new):
    """(node_id, product, field label, before, after) for every reviewed field that differs."""
    result = []
    before = {n.get('id'): n for n in (old or {}).get('nodes', []) if isinstance(n, dict)}
    remaining = {n.get('id') for n in new.get('nodes', []) if isinstance(n, dict)}
    for node in new.get('nodes', []):   # 新增商品亦記入修改記錄
        if isinstance(node, dict) and node.get('type') == 'product' and node.get('id') not in before:
            label = str(node.get('name') or '商品')[:80]
            result.append((node.get('id'), label, '新增商品', '（無）', f"{label}（${node.get('price') or '—'}）"[:200]))
    for node_id, prior in before.items():
        if prior.get('type') == 'product' and node_id not in remaining:   # 刪除商品亦記入修改記錄
            label = str(prior.get('name') or '商品')[:80]
            result.append((node_id, label, '刪除商品', f"{label}（${prior.get('price') or '—'}）"[:200], '（已從海報刪除）'))
    for node in new.get('nodes', []):
        prior = before.get(node.get('id'))
        if not isinstance(node, dict) or not prior:
            continue
        label = str(node.get('name') or prior.get('name') or node.get('text') or '元素')[:80]
        for key, field in REVIEW_FIELDS.items():
            a, b = prior.get(key), node.get(key)
            if key in REVIEW_SHOWN:
                if node.get('type') != 'product' or REVIEW_SHOWN[key](a) == REVIEW_SHOWN[key](b):
                    continue
                a, b = REVIEW_SHOWN[key](a), REVIEW_SHOWN[key](b)
            if (a or '') != (b or '') and str(a or '') != str(b or ''):
                result.append((node.get('id'), label, field, '' if a is None else str(a)[:200], '' if b is None else str(b)[:200]))
        if node.get('type') == 'product':
            a, b = picture_names(old, prior), picture_names(new, node)
            if a != b:
                result.append((node.get('id'), label, '商品圖片', a[:200], b[:200]))
            else:   # 檔名相同而圖片內容換了（例如重新上傳同名圖片）：亦要記下換了哪張圖，買手才知道要看甚麼
                was, now_ = picture_images(old, prior), picture_images(new, node)
                if [x for _, x in was] != [y for _, y in now_]:
                    changed = [code or f'第 {i} 張' for i, ((_, x), (code, y)) in enumerate(zip(was, now_), 1) if x != y] or ['圖片數目']
                    result.append((node.get('id'), label, '商品圖片', a[:200], f"{b}（已更換圖片：{'、'.join(changed)}）"[:200]))
            a, b = picture_codes(old, prior), picture_codes(new, node)
            if a != b:   # 付印貨號改變（換成另一件商品）：寫入修改記錄，該商品須重新核對
                result.append((node.get('id'), label, '貨號', a[:200], b[:200]))
            elif prior.get('price2') and node.get('price2'):
                old_owners, new_owners = price_owners(old, prior), price_owners(new, node)
                if old_owners != new_owners:
                    result.append((node.get('id'), label, '售價對應貨號',
                                   '、'.join(old_owners or ())[:200], '、'.join(new_owners or ())[:200]))
    return result


def check_review_save(campaign_id, user, project):
    """Before an archive save: 採購 (no edit permission) may only save text/price/picture changes during review.
    Returns the previous snapshot so the changes can be logged after the save."""
    previous = latest_project(campaign_id)
    if 'edit' in user['permissions'] or 'admin' in user['permissions']:
        return previous
    if 'submit' not in user['permissions']:
        raise HTTPException(403, '只有市場部可以編輯海報')
    db = connect()
    try:
        row = db.execute('SELECT status FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
    finally:
        db.close()
    if not row:
        raise HTTPException(404, '找不到此海報申請')
    if row['status'] not in ('in_design', 'revising', 'pur_review'):
        raise HTTPException(409, f"目前狀態「{STATUS_NAMES[row['status']]}」採購不能修改海報（市場部開始製作後才可修改）")
    problem = review_violation(previous, project if isinstance(project, dict) else {})
    if problem:
        raise HTTPException(422, problem)
    return previous


def log_review_changes(campaign_id, user, previous, project):
    """Record what changed while 採購 is reviewing; a changed product needs to be checked again."""
    db = connect()
    try:
        with db:
            row = db.execute('SELECT status,review_round FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
            # 第一、二輪期間市場部及採購的修改都記錄（顯示在編輯頁的修改記錄）。
            if not row or row['status'] not in ROUND_OF or not previous:
                return []
            changes = review_changes_between(previous, project)
            stamp, round_no = now(), ROUND_OF[row['status']] if row['status'] != 'pur_review' else (row['review_round'] or 0)
            for node_id, product, field, before, after in changes:
                # 自動保存會在輸入期間多次保存：同一人連續修改同一欄位只留一行（保留最初的原值）。
                last = db.execute('SELECT * FROM review_changes WHERE campaign_id=? AND round=? ORDER BY id DESC LIMIT 1', (campaign_id, round_no)).fetchone()
                if last and (last['actor'], last['node_id'], last['field']) == (user['username'], node_id, field):
                    if last['before'] == after:
                        db.execute('DELETE FROM review_changes WHERE id=?', (last['id'],))   # 改回原值
                    else:
                        db.execute('UPDATE review_changes SET after=?,at=?,product=? WHERE id=?', (after, stamp, product, last['id']))
                    continue
                db.execute('INSERT INTO review_changes(campaign_id,round,at,actor,actor_name,node_id,product,field,before,after) VALUES(?,?,?,?,?,?,?,?,?,?)',
                           (campaign_id, round_no, stamp, user['username'], user['name'], node_id, product, field, before, after))
            # 改過的商品須重新核對：清除其他買手對該商品的簽名（修改人自己的簽名保留）。
            for node_id in {c[0] for c in changes}:
                db.execute('DELETE FROM review_signoffs WHERE campaign_id=? AND round=? AND node_id=? AND username<>?',
                           (campaign_id, round_no, node_id, user['username']))
            return changes
    finally:
        db.close()


# ── A2 核對完成後選出 A3：商品內容沿用已核對的 A2，不再交採購核對 ─────────────────────
A3_THEMES = {'value': 10, 'member': 8, 'frozen': 10, 'wine': 10}
MATERIAL_NAMES = {'value': 'A3 至優價', 'member': 'A3 會員', 'frozen': 'A3 急凍', 'wine': 'A3 美酒'}


def a3_sheet(project):
    """A3 所選商品（已經採購核對）的內容寫成標準活動表，供排版後核對。"""
    records, c = [], project.get('campaign') or {}
    for node in project.get('nodes', []):
        if not isinstance(node, dict) or node.get('type') != 'product':
            continue
        # 貨號及兩件各自售價按「哪張圖擁有第二件售價」寫（圖片次序＝疊放次序，調換前後不可令兩件售價對調）。
        owners = price_owners(project, node)
        # 沒有兩件各自售價時，圖片次序只是疊放層級：按匯入時活動表的貨號次序（groupCodes）寫，其餘按貨號排序，
        # 只調換層級不可令 code／code2 對調（亦不可因此被當作不同內容而另建 A3）。
        sheet_order = [str(c) for c in node.get('groupCodes') or [] if c]
        rank = lambda c: (sheet_order.index(c) if c in sheet_order else len(sheet_order), c)
        codes = list(dict.fromkeys([*(owners or ()), *sorted(printed_codes(project, node), key=rank)]))
        if len(codes) > 4:   # 活動表（code–code4）最多四件：寫不下的貨號最終確認必定對不上，先拒絕而不建立任務
            raise HTTPException(422, f"「{node.get('name') or '未命名商品'}」有 {len(codes)} 個貨號（{'、'.join(codes)}），"
                                     '活動表每格最多四個貨號，不能選出到 A3；請先在 A2 把此格拆成最多四件')
        record = {'campaign': c.get('name', ''), 'start': c.get('start', ''), 'end': c.get('end', ''), 'stores': c.get('stores', ''),
                  'brand': node.get('brand', ''), 'name': node.get('name', ''), 'spec': node.get('spec', ''), 'price': node.get('price', ''),
                  'quantity': node.get('quantity', 1), 'price2': node.get('price2', ''), 'originalPrice': node.get('originalPrice', ''),
                  'originalPriceMax': node.get('originalPriceMax', ''), 'originalPrice2': node.get('originalPrice2', ''),
                  # 海報實際採用的產地（選了國旗而沒有名稱時用國旗代碼），品類決定由哪位買手負責：都須與海報相同。
                  'origin': shown_origin(node)[1] or shown_origin(node)[0], 'category': node.get('category') or '',
                  # A2 海報實際的角標、平均價取整及刪除線：A3 排版不可改動（付印單價、角標都按此核對）。
                  'badge': node.get('badge') or '', 'averageRounding': node.get('averageRounding') or 'tenth',
                  'originalStrike': bool(node.get('originalStrike'))}
        for number, value in enumerate(codes, 1):
            record['code' if number == 1 else f'code{number}'] = value
        # 每件（主貨號及 code2–code4）那張圖的圖片庫 Item_ID：排版時換錯任何一件的圖（保留貨號）亦會在「完成排版」及最終確認時被找出。
        for (_, id_key), value in zip(ITEM_ID_KEYS, codes):
            items = sorted(row_item_ids(project, node, {'code': value}))
            if len(items) == 1:
                record[id_key] = items[0]
        if not codes:
            # 沒有印貨號的商品：按每張圖的圖片庫 Item_ID 核對（排版時換了任何一張圖都會被找出）。
            items = sorted(node_item_ids(project, node))
            if len(items) > 4:
                raise HTTPException(422, f"「{node.get('name') or '未命名商品'}」有 {len(items)} 張不同的圖片庫商品圖，"
                                         '活動表每格最多記下四個 Item_ID，不能選出到 A3；請先在 A2 把此格拆成最多四件')
            for (_, id_key), value in zip(ITEM_ID_KEYS, items):
                record[id_key] = value
        records.append(record)
    return poster_csv(records)


def derive_fingerprint(theme, sheet, project):
    """A3 的去重指紋：版式＋已核對商品內容（A3 活動表：名稱、價錢、規格、貨號…，按所選次序）＋每件商品各自用的圖。
    A2 重新開啟改了價錢或圖片（包括兩件商品對調配圖）後再選出，內容不同即建立新的 A3，不可沿用舊版本。
    圖按商品卡 id 及每張圖的付印貨號記下：同一格內兩件商品（R1、B2）對調配圖亦算不同。
    （A3 的卡沿用 A2 的 id；排版會改卡的次序及位置，不改 id 及每個貨號的配圖。）"""
    import hashlib
    # 每張圖連同圖片庫 Item_ID：只更正 Item_ID（圖片內容相同）亦算不同內容。
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    item_id = lambda p: str((assets.get(p.get('productId')) or {}).get('externalId') or '').strip()
    images = sorted([str(n.get('id')), sorted([*pair, item_id(p)] for pair, p in zip(
                        picture_images(project, n), [p for p in n.get('pictures') or [{'productId': n.get('productId')}] if isinstance(p, dict)]))]
                    for n in project.get('nodes', []) if isinstance(n, dict) and n.get('type') == 'product')
    text = bytes(sheet).decode('utf-8-sig') if isinstance(sheet, (bytes, bytearray, memoryview)) else str(sheet)
    # 按活動表內容比較，不按檔案寫法：升級後表頭多了欄（例如 Item_ID）或貨號次序規則改了，內容相同仍算同一份。
    # Item_ID 不計（每件的圖已在 images 按貨號記下）；沒有兩件各自售價時貨號次序不計（只是圖片疊放層級）。
    rows = []
    for record in csv.DictReader(io.StringIO(text)):
        content = {k: v for k, v in record.items() if k and v and not k.startswith('Item_ID')}
        codes = [content.pop(k) for k in ('code', 'code2', 'code3', 'code4') if k in content]
        rows.append(sorted({**content, 'codes': json.dumps(codes if content.get('price2') else sorted(codes))}.items()))
    return 'v6:' + hashlib.sha256(json.dumps([theme, rows, images], ensure_ascii=False).encode()).hexdigest()


def backfill_derive_keys(db, campaign_id):
    """較早（或指紋格式較舊）的 A3 沒有內容指紋：按它的活動表、存檔中的版式及商品圖補上，升級後重複選出亦會沿用。
    版式取未開啟時的 pendingTheme，已排版的取 retailTheme；認不出版式的不補（寧可新建，不可錯誤沿用）。"""
    rows = db.execute("SELECT w.campaign_id, s.data FROM workflow w JOIN workflow_sheets s ON s.campaign_id=w.campaign_id "
                      "WHERE w.derived_from=? AND w.status<>'cancelled' AND (w.derive_key IS NULL OR w.derive_key NOT LIKE 'v6:%')",
                      (campaign_id,)).fetchall()
    for row in rows:
        project = latest_project(row['campaign_id']) or {}
        theme = project.get('pendingTheme') or project.get('retailTheme')
        if theme in A3_THEMES:
            db.execute('UPDATE workflow SET derive_key=? WHERE campaign_id=?',
                       (derive_fingerprint(theme, row['data'], project), row['campaign_id']))


def derived_twin(db, campaign_id, key):
    """同一張 A2 以相同版式及相同已核對內容已建立、未取消的 A3：重複提交時沿用，不再多派一張任務。"""
    backfill_derive_keys(db, campaign_id)
    return db.execute("SELECT campaign_id, code FROM workflow WHERE derived_from=? AND derive_key=? AND status<>'cancelled'",
                      (campaign_id, key)).fetchone()


def purchase_checked(campaign_id):
    """A2 是否經採購完成核對後才進入最終確認：最後一次進入「待最終確認」不可是到期自動鎖定
    （之後被要求修改、再按流程確認交最終確認的則算）。"""
    db = connect()
    try:
        last = db.execute("SELECT action FROM workflow_events WHERE campaign_id=? AND to_status='final_review' AND from_status IS NOT 'final_review' "
                          'ORDER BY id DESC LIMIT 1', (campaign_id,)).fetchone()
    finally:
        db.close()
    return not last or last['action'] != 'auto_lock'


def derive_refusal(source, project):
    """不可由此任務選出 A3 的原因（頁面按此決定是否顯示入口，選出時再檢查一次）；可以時為 None。"""
    if source['derived_from']:
        return '此任務本身是由 A2 選出的 A3，不可再選出 A3；請在原本的 A2 選出'
    p = project or {}
    theme = p.get('retailTheme') if p.get('template') == 'retail' else None
    if (theme or dict(source).get('material')) in A3_THEMES:   # 海報本身的版式；未排版時看建單時選的物料
        return '只可由 A2 海報選出 A3 商品；此任務本身是 A3 海報'
    if source['status'] not in ('final_review', 'approved'):
        return 'A2 須完成採購兩輪核對（待最終確認或已批核）後，才可選出 A3 商品'
    if not purchase_checked(source['campaign_id']):
        return ('A2 是到審批截止時間自動鎖定的，商品未經採購完成核對，不可選出 A3；'
                '請先由最終審批人要求修改，完成採購核對後再選出')
    return None


def derive_poster(user, campaign_id, node_ids, theme='value'):
    """New A3 task from products picked on an A2 that 採購 has finished reviewing (two rounds)."""
    import uuid
    try:
        from .archives import save_version
    except ImportError:
        from archives import save_version
    if not {'submit', 'edit', 'admin'} & set(user['permissions']):
        raise HTTPException(403, '只有採購或市場部可以選出 A3 商品')
    if theme not in A3_THEMES:
        raise HTTPException(422, '請選擇 A3 版式')
    if not isinstance(node_ids, list) or not node_ids or len(set(node_ids)) != len(node_ids):
        raise HTTPException(422, '請選擇要放上 A3 的商品')
    if len(node_ids) > A3_THEMES[theme]:
        raise HTTPException(422, f'此 A3 版式最多 {A3_THEMES[theme]} 件商品')
    db = connect()
    try:
        source = db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
    finally:
        db.close()
    if not source:
        raise HTTPException(404, '找不到此海報申請')
    project = latest_project(campaign_id)
    refusal = derive_refusal(source, project)
    if refusal:
        raise HTTPException(409, refusal)
    goods = {n.get('id'): n for n in (project or {}).get('nodes', []) if isinstance(n, dict) and n.get('type') == 'product'}
    if any(i not in goods for i in node_ids):
        raise HTTPException(422, '所選商品不在 A2 海報上')
    nodes = [goods[i] for i in node_ids]
    used = {p.get('productId') for n in nodes for p in (n.get('pictures') or [{'productId': n.get('productId')}])}
    new_id = str(uuid.uuid4())
    snapshot = {**project, 'nodes': nodes, 'products': [a for a in project.get('products', []) if a.get('id') in used],
                'archiveCampaignId': new_id, 'revision': 1, 'history': [], 'pendingTheme': theme}
    for key in ('posterCode', 'parentArchiveId', 'reviewedRevision', 'confirmedBy', 'savedBy', 'approvedRevision', 'templateImage',
                'retailBackground', 'backgroundPlacement'):   # A2 的整張自訂底圖不可蓋過 A3 版式
        snapshot.pop(key, None)
    stamp = now()
    name = f"{source['name']}（A3）"[:120]
    # 同一活動的 A3：希望完成日期及審批截止按活動日期（與按活動提交相同）；沒有活動日期時沿用 A2 的設定。
    due, lock = activity_dates(source['activity_id']) if source['activity_id'] else (None, None)
    due, lock = due or source['due_date'], lock or source['lock_at']
    lock = parse_moment(lock)
    lock = lock.isoformat() if lock else None
    sheet = a3_sheet(snapshot)   # 先寫好活動表：寫不下（例如超過四個貨號）時不建立任何任務或版本
    derive_key = derive_fingerprint(theme, sheet, snapshot)
    db = connect()
    try:
        with db:
            twin = derived_twin(db, campaign_id, derive_key)
    finally:
        db.close()
    if twin:
        return {'campaign_id': twin['campaign_id'], 'code': twin['code'], 'existing': True}
    # 先以 A2 已存的圖片引用建立 A3 的第一個版本（圖片不重複上傳）；存檔失敗時不會留下沒有海報資料的任務。
    save_version({'campaignId': new_id, 'project': snapshot, 'latestOnly': True}, references_only=True)
    db = connect()
    twin = None
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            # 同時送出的兩個相同請求：先寫入的建立任務，後到的在鎖內看到它並沿用（剛存的版本在下面移除）。
            twin = derived_twin(db, campaign_id, derive_key)
            if twin:
                raise HTTPException(409)
            code = next_code(db)
            # A3 屬於 A2 的同一活動：活動進度要列出它，未批核前活動不可算完成。
            activity = source['activity_id'] and db.execute('SELECT name FROM activities WHERE id=?', (source['activity_id'],)).fetchone()
            label = f"{activity['name']} · {MATERIAL_NAMES[theme]}" if activity else source['activity_label']
            db.execute('INSERT INTO workflow(campaign_id,code,name,start,end,stores,product_count,status,priority,due_date,lock_at,note,'
                       'created_by,created_by_name,created_at,updated_at,review_round,pop_no,derived_from,final_approver,final_approver_name,'
                       'activity_id,activity_label,derive_key,derive_images) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                       (new_id, code, name, source['start'], source['end'], source['stores'], len(nodes), 'submitted', source['priority'], due, lock,
                        f"由 {source['code']} {source['name']} 選出的 A3；商品內容已經採購核對，市場部排版後直接交最終確認。",
                        user['username'], user['name'], stamp, stamp, MAX_ROUNDS, next_pop(db), campaign_id,
                        source['final_approver'], source['final_approver_name'],   # 沿用 A2 的最終審批人
                        source['activity_id'], label, derive_key,
                        # 選出時已核對的商品圖（排版時換了實際圖片會被找出，即使 Item_ID 相同）
                        json.dumps(derive_record(snapshot))))
            # A3 的活動表＝選出時已核對的商品內容：「完成排版」及最終確認都按此核對，排版時不可改動商品內容。
            db.execute('INSERT INTO workflow_sheets VALUES(?,?,?,?,?,?)',
                       (new_id, f'{code}-A3已核對商品.csv', 'csv', sheet, user['username'], stamp))
            event(db, new_id, user, 'derive', None, 'submitted', f"由 {source['code']} 選出 {len(nodes)} 件商品製作 A3")
            event(db, campaign_id, user, 'derive', source['status'], source['status'], f"選出 {len(nodes)} 件商品製作 A3（{code}）")
    except Exception:
        delete_campaign_versions(new_id, user['username'], missing_ok=True)   # 任務建立失敗：移除剛存的版本
        if not twin:
            raise
    finally:
        db.close()
    if twin:
        return {'campaign_id': twin['campaign_id'], 'code': twin['code'], 'existing': True}
    announce(new_id, 'submitted', 'A3 商品由已核對的 A2 選出，請排版後直接提交最終確認')
    return {'campaign_id': new_id, 'code': code}


@router.post('/{campaign_id}/derive')
async def workflow_derive(campaign_id: str, request: Request):
    body = await json_body(request)
    return await run_in_threadpool(derive_poster, request.state.user, campaign_id, body.get('nodeIds'), body.get('theme') or 'value')


def get_item(campaign_id, user):
    enforce_deadlines()
    db = connect()
    try:
        row = db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
        events = [dict(e) for e in db.execute('SELECT * FROM workflow_events WHERE campaign_id=? ORDER BY id DESC', (campaign_id,))]
        sheet = db.execute('SELECT filename,uploaded_by,uploaded_at,length(data) AS bytes FROM workflow_sheets WHERE campaign_id=?', (campaign_id,)).fetchone()
    finally:
        db.close()
    version = latest_versions([campaign_id]).get(campaign_id)
    if row:
        item = row_dict(row, version, user)
    elif version:
        item = legacy_item(campaign_id, version, user)
    else:
        raise HTTPException(404, '找不到此海報申請')
    for e in events:
        e['actionName'] = ACTION_NAMES.get(e['action'], e['action'])
        e['fromName'] = STATUS_NAMES.get(e['from_status'], '')
        e['toName'] = STATUS_NAMES.get(e['to_status'], '')
    item['events'] = events
    # The latest change request, for the designer revising the POP.
    item['review'] = review_info(campaign_id, review_round_of(item), user)
    item['feedback'] = next((e for e in events if e['action'] in ('request_changes', 'final_reject', 'resubmit', 'approve') and e['comment']), None) \
        if item['status'] == 'revising' else None
    # 組長／採購主管退回買手修改：組長重新確認前，在編輯頁頂部顯示退回意見。
    latest = next((e for e in events if e['action'] in ('send_back', 'confirm_round', 'resubmit', 'final_reject')), None)
    if latest and latest['action'] == 'send_back' and item['status'] in ('in_design', 'revising') \
            and (item.get('progress') or {}).get('current') in ('design', 'buyers', 'leads'):
        item['feedback'] = latest
    item['sheet'] = dict(sheet) if sheet else None
    # 頁面只在可以選出 A3 時顯示入口（到期自動鎖定、A3 任務等不顯示）。
    item['mayDerive'] = bool(row) and item['status'] in ('final_review', 'approved') and derive_refusal(row, latest_project(campaign_id)) is None
    # 更換活動表後尚未按新表修改：列出不一致之處，頁面說明為何不能確認。
    # 製作及確認期間一直列出與活動表的差異（不只更換活動表後），審批前已可看到。
    if item['status'] in ('in_design', 'revising', 'pur_review', 'final_review'):
        project = latest_project(campaign_id)
        strict = campaign_mismatch(row, project) if row else []   # 流程啟用前的存檔沒有任務資料，只按活動表核對
        # 活動日期／門店的差異已按任務列出：活動表同一欄位的一句不再重複。
        labels = {line.split('：', 1)[0] for line in strict}
        item['sheetMismatch'] = strict + [line for line in sheet_mismatch(campaign_id, project) if line.split('：', 1)[0] not in labels]
        item['campaignMismatch'] = strict
    else:
        item['sheetMismatch'], item['campaignMismatch'] = [], []
    # 待採購審核：買手看到由誰提交核對結果（只有採購主管有「採購主管提交／要求修改」）。
    item['purchaseSupervisors'] = people_list('POSTER_PURCHASE_SUPERVISORS', 'Patrick Chan')
    # 頁面按此顯示「我已核對此商品」：採購組長及採購主管可核對任何品類的商品。
    item['canSignAll'] = bool(user) and (is_purchase_lead(user) or is_pur_supervisor(user))
    lock_db = connect()
    try:
        holder = active_lock(lock_db, campaign_id)
    finally:
        lock_db.close()
    item['editLock'] = {'holder': holder['name'], 'username': holder['username'], 'expires_at': holder['expires_at']} if holder else None
    # 編輯頁發現其他人保存了新內容時顯示保存人的名稱。
    if item.get('version') and item['version'].get('savedBy'):
        person = known_person(item['version']['savedBy'])
        item['version'] = {**item['version'], 'savedByName': person['name'] if person else item['version']['savedBy']}
    return item


def ensure_editable(campaign_id, enforce=True):
    """Archive saves are refused once the POP is locked for final approval or approved."""
    if enforce:
        enforce_deadlines()
    db = connect()
    try:
        row = db.execute('SELECT status FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
    finally:
        db.close()
    if row and row['status'] in LOCKED:
        raise HTTPException(423, f"海報{STATUS_NAMES[row['status']]}，已鎖定不能再修改；如需修改請先「重新開啟」")
    if row and row['status'] == 'cancelled':
        raise HTTPException(423, '此申請已取消，不能再保存')


# ── 編輯鎖：同一時間只有一人可編輯海報（頁面每分鐘續期；離開或 5 分鐘沒有續期即自動釋放）─────────────
EDIT_LOCK_MINUTES = 5
REVIEW_EDIT = ('in_design', 'revising', 'pur_review')


def may_edit_task(user, status):
    """此人在目前狀態可否編輯：市場部（製作至修改期間），或採購（買手、組長、主管）在核對期間。"""
    p = set(user['permissions'])
    return 'admin' in p or ('edit' in p and status in EDITABLE) or ('submit' in p and status in REVIEW_EDIT)


def active_lock(db, campaign_id, stamp=None):
    row = db.execute('SELECT * FROM edit_locks WHERE campaign_id=?', (campaign_id,)).fetchone()
    stamp = stamp or datetime.now(timezone.utc)
    return dict(row) if row and parse_moment(row['expires_at']) > stamp else None


def take_lock(user, campaign_id, force=False):
    """取得或續期編輯鎖；他人仍在編輯時 409（已逾時的鎖可直接接手；管理員可強制接手）。"""
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT status FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
            if not row:
                raise HTTPException(404, '找不到此海報申請')
            if not may_edit_task(user, row['status']):
                raise HTTPException(403, f"目前狀態「{STATUS_NAMES[row['status']]}」你不可編輯此海報")
            holder = active_lock(db, campaign_id)
            if holder and holder['username'] != user['username'] and not (force and 'admin' in user['permissions']):
                raise HTTPException(409, {'code': 'edit_locked', 'holder': holder['name'], 'expires_at': holder['expires_at'],
                                          'message': f"{holder['name']} 正在編輯此海報，你現在只可查看；對方離開或 {EDIT_LOCK_MINUTES} 分鐘沒有操作後可接手"})
            stamp = datetime.now(timezone.utc)
            expires = (stamp + timedelta(minutes=EDIT_LOCK_MINUTES)).isoformat()
            acquired = holder['acquired_at'] if holder and holder['username'] == user['username'] else stamp.isoformat()
            db.execute('INSERT OR REPLACE INTO edit_locks VALUES(?,?,?,?,?)', (campaign_id, user['username'], user['name'], acquired, expires))
            return {'holder': user['name'], 'username': user['username'], 'expires_at': expires}
    finally:
        db.close()


def drop_lock(user, campaign_id):
    db = connect()
    try:
        with db:
            db.execute('DELETE FROM edit_locks WHERE campaign_id=? AND username=?', (campaign_id, user['username']))
    finally:
        db.close()
    return {'released': True}


def edit_lock_guard(campaign_id, user):
    """保存海報前：他人持有編輯鎖時拒絕（423）。鎖由頁面開啟任務時取得及續期（保存本身不取得）。非任務的自由編輯不受影響。"""
    db = connect()
    try:
        row = db.execute('SELECT status FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
        if not row or row['status'] in LOCKED or row['status'] == 'cancelled':
            return
        holder = active_lock(db, campaign_id)
    finally:
        db.close()
    if holder and holder['username'] != user['username']:
        raise HTTPException(423, {'code': 'edit_locked', 'holder': holder['name'],
                                  'message': f"{holder['name']} 正在編輯此海報，你的修改未保存；請等對方完成後重新開啟"})


def sheet_kind(filename):
    kind = filename.rsplit('.', 1)[-1].lower()
    if kind not in ('xlsx', 'csv'):
        raise HTTPException(415, '請上傳採購部改價表（.xlsb／.xlsx），或活動表 .xlsx／UTF-8 .csv')
    return kind


# ── 採購部改價表：一份改價表＝多張海報（每個推廣類別一張），各自轉成標準活動表 ────────────
def price_sheet_parts(data, filename):
    """[(poster, csv bytes, sheet filename, info)] for every poster in a 改價表; the check result for 採購."""
    parsed = parse_price_sheet(data, filename)
    stem = re.sub(r'\.(xlsb|xlsx)$', '', filename, flags=re.I)[:80]
    parts = []
    for poster in parsed['posters']:
        sheet = poster_csv(poster['records'])
        parts.append((poster, sheet, f"{stem} · {poster['name']}.csv"[:200]))
    return parsed, parts


def check_price_sheet(data, filename, today=None):
    """Same shape as check_campaign: issues point at the 改價表's own rows (the sheet cannot be edited here)."""
    try:
        parsed, parts = price_sheet_parts(data, filename)
    except HTTPException as exc:
        return {'ok': False, 'issues': [{'row': None, 'field': None, 'level': 'error', 'message': exc.detail}], 'cells': [], 'summary': None, 'readonly': True}
    issues, posters = [{'row': e['row'], 'field': None, 'level': 'error', 'message': e['message']} for e in parsed['errors']], []
    for poster, sheet, _ in parts:
        # 改價表的海報可由市場部分開（確認時才限 18 格），檢查時只提醒，不擋提交：此處不設格數上限，
        # 否則同一推廣類別超過 30 格時採購須先拆源文件，不能進入分配。
        # 超長名稱／品牌：提醒（確認分配時須縮短，不會截斷）；檢查其餘欄位時先按上限截取，免得同一問題報成錯誤擋住分配。
        for s in poster['slots']:
            for field, label in (('name', '商品名稱'), ('brand', '品牌')):
                if len(str(s['record'].get(field) or '')) > TEXT_LIMITS[field]:
                    issues.append({'row': s['row'], 'field': None, 'level': 'warning', 'poster': poster['name'],
                                   'message': f"{poster['name']}：第 {s['row']} 行的{label}有 {len(s['record'][field])} 字，超過 {TEXT_LIMITS[field]} 字上限"
                                              f"（不會自動截斷），請在確認分配時縮短"})
        if any(len(str(r.get(k) or '')) > limit for r in poster['records'] for k, limit in TEXT_LIMITS.items()):
            sheet = poster_csv([{**r, **{k: str(r.get(k) or '')[:limit] for k, limit in TEXT_LIMITS.items()}} for r in poster['records']])
        result = check_campaign(sheet, 'csv', max(30, len(poster['records'])), today)
        if len(poster['records']) > MAX_SLOTS:
            issues.append({'row': None, 'field': None, 'level': 'warning', 'poster': poster['name'],
                           'message': f"{poster['name']}：有 {len(poster['records'])} 格，一張海報最多 {MAX_SLOTS} 格，建立任務前須分開海報"})
        for issue in result['issues']:
            index = (issue['row'] or 0) - 2
            row = poster['rows'][index] if 0 <= index < len(poster['rows']) else None
            issues.append({**issue, 'row': row, 'poster': poster['name'], 'message': f"{poster['name']}：{issue['message']}"})
        issues += [{'row': None, 'field': None, 'level': 'warning', 'message': f"{poster['name']}：{n}", 'poster': poster['name']} for n in poster['notices']]
        posters.append({'name': poster['name'], 'count': len(poster['records']), 'start': poster['records'][0]['start'], 'end': poster['records'][0]['end']})
    first = parts[0][0]['records'][0] if parts else {'start': '', 'end': '', 'stores': ''}
    return {'ok': not any(i['level'] == 'error' for i in issues), 'issues': issues, 'cells': [], 'readonly': True,
            'summary': {'name': f"改價表 {parsed['cycle']}".strip(), 'start': first['start'], 'end': first['end'], 'stores': first['stores'],
                        'count': sum(p['count'] for p in posters)},
            'priceSheet': {'posters': posters, 'skipped': [{'row': s['row'], 'code': s['code'], 'name': s['name'], 'category': s['category'], 'reason': s['reason']}
                                                           for s in parsed['skipped']]}}


def price_sheet_for_task(db, campaign_id, name, data, filename):
    """更換改價表：按此任務原有的商品編號，從新改價表取回同一批商品（市場部改過海報名稱或分配亦可對應）。"""
    current = db.execute('SELECT data,kind FROM workflow_sheets WHERE campaign_id=?', (campaign_id,)).fetchone()
    # 每格的全部商品編號（主商品及同一格的其他款式／第二件獨立售價）：新表同一格調換次序仍可對應。
    codes = set()
    if current and current['kind'] == 'csv':
        for record in csv.DictReader(io.StringIO(bytes(current['data']).decode('utf-8-sig'))):
            codes.update(v for v in ((record.get(k) or '').strip() for k in ('code', 'code2', 'code3', 'code4')) if v)
    parsed = parse_price_sheet(data, filename)
    # 此任務的商品在新表有錯誤（例如日期無效）：不可略過該商品照樣接受，須修正後再上傳。
    problems = [e['message'] for e in parsed['errors'] if e.get('code') in codes]
    if problems:
        raise HTTPException(422, '新改價表有錯誤，請修正後再上傳：' + '；'.join(problems[:5]) + ('…' if len(problems) > 5 else ''))
    slot_codes = lambda s: {i['code'] for i in s.get('items') or []} | {s['record'].get('code')}
    try:
        from .price_sheet import poster_records
        from .price_batches import carry_edits, own_slots
    except ImportError:
        from price_sheet import poster_records
        from price_batches import carry_edits, own_slots
    every = [s for p in parsed['posters'] for s in p['slots']]
    slots = own_slots(db, campaign_id, [s for s in every if slot_codes(s) & codes], every)
    if not slots:
        raise HTTPException(422, f"新改價表中找不到「{name}」原有的商品；如商品已全部更換，請重新上傳改價表由市場部分配")
    # 新表沒改的欄位沿用採購確認時的修改（改名、Hero、版式分行），不可被新表的原始值蓋回。
    slots, layout = carry_edits(db, campaign_id, slots)
    records = poster_records(slots, name)
    if layout:
        records[0]['layoutRows'] = layout
    sheet = poster_csv(records)
    stem = re.sub(r'\.(xlsb|xlsx)$', '', filename, flags=re.I)[:80]
    kind, info = parse_sheet(sheet, f'{stem} · {name}.csv')
    missing = len(codes - set().union(*(slot_codes(s) for s in slots)) - {''})
    if missing:
        info['reminders'] = '；'.join(filter(None, [f'新改價表少了 {missing} 件原有商品（可能已改為不出海報或移除）', info.get('reminders')]))
    return kind, sheet, f'{stem} · {name}.csv'[:200], info


def check_price_sheet_draft(user, data, filename):
    """檢查改價表；沒有錯誤時同時建立草稿（自動切分的活動、AI 整理的商品名稱），讓採購在同一頁確認商品名稱及 Hero。"""
    result = check_price_sheet(data, filename)
    if result['ok']:
        try:
            from .price_batches import create_batch
        except ImportError:
            from price_batches import create_batch
        result['batch'] = create_batch(user, data, filename, {}, status='draft')
    return result


def sheet_parts(data, filename):
    """[(kind, sheet bytes, filename, info)]: one entry for an activity sheet, one per poster for a 改價表."""
    if is_price_sheet(data, filename):
        parsed, parts = price_sheet_parts(data, filename)
        if parsed['errors']:
            more = f"（另有 {len(parsed['errors']) - 5} 項）" if len(parsed['errors']) > 5 else ''
            raise HTTPException(422, '改價表有錯誤，請先按「檢查 Excel」修正：' + '；'.join(f"第 {e['row']} 行 {e['message']}" for e in parsed['errors'][:5]) + more)
        result = []
        for poster, sheet, name in parts:
            kind, info = parse_sheet(sheet, name)
            info['reminders'] = '；'.join(filter(None, ['、'.join(poster['notices']), info.get('reminders')]))[:1500]
            result.append((kind, sheet, name, info))
        return result
    kind, info = parse_sheet(data, filename)
    return [(kind, data, filename, info)]


def issue_text(issue):
    where = f"第 {issue['row']} 行" if issue['row'] else '活動表'
    return f"{where}：{issue['message']}"


def parse_sheet(data, filename):
    """Same check 採購 runs before submitting; errors block, reminders go into the event so 市場部 sees them."""
    kind = sheet_kind(filename)
    # 與市場部編輯器匯入（/api/import-campaign?limit=18）相同上限：否則任務建立後市場部才無法匯入。
    result = check_campaign(data, kind, MAX_SLOTS)
    errors = [issue_text(i) for i in result['issues'] if i['level'] == 'error']
    if errors:
        more = f'（另有 {len(errors) - 5} 項）' if len(errors) > 5 else ''
        raise HTTPException(422, '活動表有錯誤，請先按「檢查 Excel」修正：' + '；'.join(errors[:5]) + more)
    first = result['summary']
    reminders = [issue_text(i) for i in result['issues'] if i['level'] == 'warning']
    return kind, {'name': first['name'][:120] or '未命名活動', 'start': first['start'], 'end': first['end'],
                  'stores': first['stores'][:200], 'product_count': first['count'],
                  'reminders': ('活動表提醒（採購已確認）：' + '；'.join(reminders))[:1500] if reminders else ''}


def with_reminders(comment, info):
    return '\n'.join(part for part in (comment, info.get('reminders')) if part)


def known_person(username):
    with auth_database() as adb:
        return adb.execute('SELECT * FROM known_users WHERE username=?', (username or '',)).fetchone()


def final_approver_choice(username):
    """A final approver must have signed in before and be able to approve (採購 or 管理員)."""
    if not username:
        return None, None
    person = known_person(username)
    if not person or not set(json.loads(person['roles'])) & {'marketing', 'purchaser', 'admin'}:
        raise HTTPException(422, '最終審批人須為曾登入本系統的市場部、採購同事或管理員')
    return person['username'], person['name']


def create(user, data, filename, priority, due_date, note, final_approver=None, lock_at=None, activity=None, material=None, submit_key=None):
    """One task for an activity sheet. 採購部's 改價表 waits for 市場部 to choose products and posters (price_batches).
    submit_key：頁面為每份檢查過的檔案產生的提交識別；已建單而回應遺失時原樣重試，返回已建立的任務，不重複建單。"""
    if activity:   # 按活動提交：希望完成及審批截止日期跟活動日期（推廣週期日曆），不用採購自行選擇
        due_date, lock_at = activity_dates(activity)
    if is_price_sheet(data, filename):
        try:
            from .price_batches import create_batch
        except ImportError:
            from price_batches import create_batch
        # 與「檢查 Excel」同一套檢查：有錯誤不可建立批次（否則要到市場部確認分配時才失敗）。
        errors = [(f"第 {i['row']} 行 " if i.get('row') else '') + i['message'] for i in check_price_sheet(data, filename)['issues'] if i['level'] == 'error']
        if errors:
            more = f"（另有 {len(errors) - 5} 項）" if len(errors) > 5 else ''
            raise HTTPException(422, '改價表有錯誤，請先按「檢查 Excel」修正：' + '；'.join(errors[:5]) + more)
        options = {'priority': priority, 'due': due_date, 'note': note, 'final_approver': final_approver, 'lock_at': lock_at}
        final_approver_choice(final_approver)   # 上傳時已檢查，分配時不會才失敗
        parse_moment(lock_at)
        return create_batch(user, data, filename, options, activity, material, submit_key=submit_key)
    parts = sheet_parts(data, filename)
    for _, _, _, info in parts:
        check_activity_period(activity, info.get('start'), info.get('end'))
    # 按市場部建立的活動提交：記下活動及物料，市場部開啟時按物料套用版式。
    activity, material, activity_label = activity_choice(activity, material)
    approver, approver_name = final_approver_choice(final_approver)
    lock = parse_moment(lock_at)
    created = []
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            earlier = [dict(r) for r in db.execute('SELECT campaign_id, code, name, product_count FROM workflow WHERE created_by=? AND submit_key=? '
                                                   'ORDER BY created_at, code', (user['username'], submit_key))] if submit_key else []
            if earlier:
                return {**earlier[0], 'created': earlier, 'existing': True}
            for kind, sheet, name, info in parts:
                created.append(insert_item(db, user, kind, sheet, name, info, priority, due_date, note, approver, approver_name, lock,
                                           activity, material, activity_label, submit_key))
    finally:
        db.close()
    for item in created:
        announce(item['campaign_id'], 'submitted', note)
    return {**created[0], 'created': created}


def insert_item(db, user, kind, data, filename, info, priority, due_date, note, approver, approver_name, lock, activity, material, activity_label,
                submit_key=None, batch_id=None):
    """batch_id：由改價表建立的任務記下該改價表（任務與改價表的正式關聯，不用再在改價表的任務清單裏搜尋）。"""
    import uuid
    campaign_id = str(uuid.uuid4())
    stamp = now()
    code = next_code(db)
    db.execute('INSERT INTO workflow(campaign_id,code,name,start,end,stores,product_count,status,priority,due_date,note,'
               'created_by,created_by_name,created_at,updated_at,final_approver,final_approver_name,lock_at,pop_no,activity_id,material,activity_label,submit_key,'
               'batch_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
               (campaign_id, code, info['name'], info['start'], info['end'], info['stores'], info['product_count'],
                'submitted', priority, due_date, note, user['username'], user['name'], stamp, stamp,
                approver, approver_name, lock.isoformat() if lock else None, next_pop(db), activity, material, activity_label, submit_key, batch_id))
    db.execute('INSERT INTO workflow_sheets VALUES(?,?,?,?,?,?)', (campaign_id, filename, kind, data, user['username'], stamp))
    event(db, campaign_id, user, 'submit', None, 'submitted', with_reminders(note, info))
    return {'campaign_id': campaign_id, 'code': code, 'name': info['name'], 'product_count': info['product_count']}


def adopt(db, campaign_id, user):
    """Give a pre-workflow campaign a workflow row the first time someone acts on it."""
    row = db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
    if row:
        return row
    version = latest_versions([campaign_id]).get(campaign_id)
    if not version:
        raise HTTPException(404, '找不到此海報申請')
    item = legacy_item(campaign_id, version)
    db.execute('INSERT INTO workflow(campaign_id,code,name,start,end,stores,product_count,status,priority,created_by,created_by_name,'
               'created_at,assignee,assignee_name,confirmed_by,confirmed_by_name,confirmed_at,updated_at,adopted) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)',
               (campaign_id, next_code(db), item['name'], item['start'], item['end'], item['stores'], item['product_count'], item['status'],
                'normal', item['created_by'] or user['username'], item['created_by_name'], item['created_at'], item['assignee'],
                item['assignee_name'], item['confirmed_by'], item['confirmed_by_name'], item['confirmed_at'], now()))
    return db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()


# 舊流程的操作（只保留名稱供舊記錄顯示）：一律拒絕，見 act()。
RETIRED_ACTIONS = ('submit_review', 'approve', 'request_changes')
PERMISSION_MESSAGES = {'final_approve': '只有市場部主管（或指定的最終審批人）可以最終確認', 'final_reject': '只有市場部主管（或指定的最終審批人）可以最終確認',
                       'resubmit': '只有提交人或管理員可以修改活動表', 'cancel': '只有提交人或管理員可以取消申請',
                       'set_final': '只有提交人或管理員可以指定最終審批人', 'export': '只有市場部或倉務可以匯出印刷檔'}


def entitled(action, item, user):
    """Whether this person could ever take the action on this item (403 if not; otherwise the state is wrong, 409)：按流程表的「誰」。"""
    if 'admin' in user['permissions']:
        return True
    rule = ACTION_RULES.get(action)
    return bool(rule and rule.who(rule_context(item, user, None))) if rule else 'edit' in user['permissions']


def changes_since_design(db, campaign_id, round_no):
    """本輪自「市場部完成海報」之後的修改（名稱、價錢、圖片、貨號、刪除等）筆數；市場部製作期間的修改不計。"""
    design = db.execute("SELECT MAX(at) at FROM round_confirms WHERE campaign_id=? AND round=? AND stage='design'", (campaign_id, round_no)).fetchone()
    since = design['at'] if design and design['at'] else ''
    return db.execute('SELECT COUNT(*) FROM review_changes WHERE campaign_id=? AND round=? AND at>?', (campaign_id, round_no, since)).fetchone()[0]


def version_no(version):
    return (version or {}).get('revision')


def stale_click(expect, round_no, stage):
    """按鈕按下時頁面顯示的輪次／一步已過去（例如連按兩下、別人剛確認）：拒絕，不可代確認下一步。"""
    want_round, want_stage = expect
    if (want_round and str(want_round) != str(round_no)) or (stage and want_stage and want_stage != stage):
        raise HTTPException(409, '此步已確認（可能重複按了確認），頁面已更新，請查看目前進度')


def act(user, campaign_id, action, comment='', assignee=None, sheet=None, final_approver=None, lock_at=None, expect=(None, None), seen=None,
        recipients=None, acknowledge=False, notify_next=None):
    """expect: (輪次, 一步) the page showed when the button was pressed; a repeated click (the step already confirmed) is refused."""
    comment = (comment or '').strip()[:500]
    if action in RETIRED_ACTIONS:
        # 舊流程（提交採購審核／採購主管提交／要求修改）已停用：不可繞過每輪確認及 A3 核對。
        raise HTTPException(410, f"「{ACTION_NAMES[action]}」屬舊流程，已停用：請按每輪確認（市場部完成海報 → 組長 → 採購主管 → 市場部）推進")
    enforce_deadlines()
    db = connect()
    approved_digest = reopened = sent_back = None
    # 採購名單在另一個資料庫：在取得寫入鎖之前先讀好。
    roster = buyer_roster()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            row = adopt(db, campaign_id, user)
            version = latest_versions([campaign_id]).get(campaign_id)
            item = row_dict(row, version, user, db=db, roster=roster)
            if action not in item['actions']:
                if action == 'resubmit' and row['status'] in ('in_design', 'revising', 'pur_review') and entitled(action, item, user):
                    raise HTTPException(409, '海報已在製作：如需更換活動表，請市場部先「退回採購」，再重新提交活動表')
                if action == 'confirm_buyer' and lead_or_supervisor(user):
                    raise HTTPException(403, '採購組長／採購主管不可代買手確認，請由買手確認')
                if action == 'confirm_round' and (item.get('progress') or {}).get('current') == 'buyers':
                    raise HTTPException(409, '已退回買手修改：須由買手按意見修改並按「買手確認」後，組長才可確認')
                if not entitled(action, item, user):
                    raise HTTPException(403, PERMISSION_MESSAGES.get(action, '只有市場部可以處理海報'))
                if action in ('confirm_round', 'confirm_buyer') and row['sheet_pending']:
                    problems = sheet_mismatch(campaign_id, db=db)
                    raise HTTPException(409, '活動表已更換，海報尚未按新活動表修改：' + ('；'.join(problems[:5]) or '請重新匯入活動表'))
                if action in ('confirm_round', 'confirm_buyer') and item['unchanged_since_review']:
                    raise HTTPException(409, '活動表已更換（或有修改意見），海報尚未按此修改：請市場部修改並生成預覽後再確認')
                raise HTTPException(409, f"目前狀態「{STATUS_NAMES[row['status']]}」不能{ACTION_NAMES.get(action, '執行此操作')}")
            # 確認的是頁面上核對過的內容：伺服器上的海報之後被其他人更新（內容不同），拒絕，請載入最新內容再核對。
            if (action in ('confirm_round', 'confirm_buyer', 'submit_review', 'approve', 'final_approve')
                    and isinstance(seen, str) and seen and version
                    and version.get('contentDigest') and version['contentDigest'] != seen):
                raise HTTPException(409, {'code': 'content_changed', 'message': '海報內容剛被其他人更新，請載入最新內容並重新核對'})
            if action in ('confirm_round', 'confirm_buyer') and db.execute(
                    "SELECT 1 FROM workflow_events WHERE campaign_id=? AND action='set_pop' LIMIT 1", (campaign_id,)).fetchone():
                saved = latest_project(campaign_id) or {}
                if saved.get('template') == 'retail' and saved.get('posterCode') != item['pop_code']:
                    raise HTTPException(409, 'POP Code 已修改，請市場部重新開啟編輯器並生成最新海報預覽後再確認')
            if action in NEEDS_REASON and not comment:
                raise HTTPException(422, '請填寫原因或修改意見，方便對方跟進')
            if row['derived_from'] and action in ('confirm_round', 'submit_review', 'approve', 'final_approve', 'export'):
                problems = sheet_mismatch(campaign_id, db=db)
                if problems:
                    raise HTTPException(409, 'A3 版面及商品須與已核對資料相符：' + '；'.join(problems[:5]))
            before, after, updates = row['status'], row['status'], {}
            if action == 'claim':
                after, updates = 'in_design', {'assignee': user['username'], 'assignee_name': user['name']}
            elif action == 'assign':
                target = known_person(assignee)
                if not target or not set(json.loads(target['roles'])) & {'marketing', 'admin'}:
                    raise HTTPException(422, '請選擇市場部同事（須曾登入本系統）')
                updates = {'assignee': target['username'], 'assignee_name': target['name']}
                comment = comment or f"指派給 {target['name']}"
                if before == 'submitted':
                    after = 'in_design'
            elif action in ('confirm_round', 'confirm_buyer') and (strict := campaign_mismatch(row, latest_project(campaign_id))):
                # 活動日期及門店須與任務（活動表）相同：確認時已攔下，不用等到最終確認才發現。
                raise HTTPException(409, {'code': 'campaign_mismatch', 'differences': strict,
                                          'message': '海報的活動資料與活動表不同，請市場部改正後再確認：' + '；'.join(strict)})
            elif action == 'confirm_buyer':
                # 買手確認：只作記錄（誰在何時確認），不改變狀態；由組長決定何時交採購主管。
                if not version or not version['hasPoster']:
                    raise HTTPException(409, '最新版本沒有海報預覽，請先生成海報預覽再確認')
                progress = round_progress(db, row, roster=roster)
                round_no = progress['round']
                stale_click(expect, round_no, None)
                if progress['current'] == 'design':
                    raise HTTPException(409, '市場部尚未完成海報（未按「確認（市場部完成海報）」），請稍後再確認')
                # 退回買手修改後，海報內容與退回時相同：須寫明為何不需修改（記入任務記錄），否則請先按意見修改。
                buyers_stage = next(st for st in progress['stages'] if st['key'] == 'buyers')
                if (buyers_stage.get('sentBack') and row['sendback_digest'] and version
                        and version.get('contentDigest') == row['sendback_digest'] and not comment):
                    raise HTTPException(409, {'code': 'unchanged_after_send_back',
                                              'message': '海報內容自退回後未有修改：請按退回意見修改後再確認；如確定不需修改，請寫明原因再確認'})
                if buyers_stage.get('sentBack') and comment:
                    comment = f'退回後未修改內容，原因：{comment}'[:500] if version and version.get('contentDigest') == row['sendback_digest'] else comment
                db.execute('INSERT OR REPLACE INTO round_confirms(campaign_id,round,stage,username,name,at,version) VALUES(?,?,?,?,?,?,?)',
                           (campaign_id, round_no, 'buyers', user['username'], user['name'], now(), version_no(version)))
                # 買手確認＝一併核對此買手負責的商品（及未分配負責買手的商品）：不用再逐件按「我已核對此商品」。
                directory, checked = Directory(), 0
                for product in poster_products(latest_project(campaign_id)):
                    if directory.counts({'username': user['username'], 'name': user['name']}, product['category']):
                        checked += db.execute('INSERT OR IGNORE INTO review_signoffs VALUES(?,?,?,?,?,?)',
                                              (campaign_id, review_round_of(row), product['id'], user['username'], user['name'], now())).rowcount
                comment = comment or f"第 {round_no} 輪買手確認" + (f"（核對 {checked} 件商品）" if checked else '')
            elif action == 'confirm_round':
                # 本輪的下一步確認；市場部確認後第一輪進入第二輪，第二輪鎖定交市場部主管最終確認。
                if not version or not version['hasPoster']:
                    raise HTTPException(409, '最新版本沒有海報預覽，請先生成海報預覽再確認')
                progress = round_progress(db, row, roster=roster)
                stage, round_no = progress['current'], progress['round']
                stale_click(expect, round_no, stage)
                if stage not in STAGES or not may_confirm_stage(stage, user, progress):
                    raise HTTPException(403, '目前未輪到你確認')
                db.execute('INSERT OR REPLACE INTO round_confirms(campaign_id,round,stage,username,name,at,version) VALUES(?,?,?,?,?,?,?)',
                           (campaign_id, round_no, stage, user['username'], user['name'], now(), version_no(version)))
                comment = comment or f"第 {round_no} 輪{STAGE_NAMES[stage]}"
                if stage == 'design' and row['derived_from']:
                    # 由 A2 選出的 A3：商品已經採購兩輪核對，市場部排版完成後直接交最終確認；排版不可改動已核對的商品內容。
                    after, updates = 'final_review', {'review_round': MAX_ROUNDS}
                    comment = '由 A2 選出的 A3 排版完成，交最終確認（商品已經採購核對）'
                else:
                    # 縮短確認鏈：採購主管確認時，本輪自市場部完成海報後沒有任何修改 → 市場部確認自動完成（不用再按）。
                    unchanged_round = stage == 'supervisor' and not changes_since_design(db, campaign_id, round_no)
                    if unchanged_round:
                        db.execute('INSERT OR REPLACE INTO round_confirms(campaign_id,round,stage,username,name,at,version) VALUES(?,?,?,?,?,?,?)',
                                   (campaign_id, round_no, 'marketing', 'system', '系統（本輪沒有修改）', now(), version_no(version)))
                        comment = f"{comment}；本輪沒有修改，不需市場部再確認"[:500]
                if stage == 'design' and row['derived_from']:
                    pass
                elif round_progress(db, row, roster=roster)['current'] in (None, 'final'):
                    after = 'revising' if round_no == 1 else 'final_review'
                    # 第一輪沒有修改亦須走第二輪（流程：第一輪 → 第二輪 → 市場部主管最終確認），不可跳過第二輪。
                    if round_no == 1:
                        # 第一輪市場部確認後直接進入第二輪：第二輪「市場部完成海報」按這次確認記錄，不用再按一次。
                        updates = {'review_round': 2}
                        db.execute('INSERT OR REPLACE INTO round_confirms(campaign_id,round,stage,username,name,at,version) VALUES(?,?,?,?,?,?,?)',
                                   (campaign_id, 2, 'design', user['username'], user['name'], now(), version_no(version)))
                        comment = f"{comment}；進入第二輪（不用再按完成海報），由採購組長、採購主管確認，買手可再核對"[:500]
            elif action == 'send_back':
                # 組長／採購主管寫意見退回買手修改：本輪買手確認、逐件核對及組長、主管、市場部的確認作廢
                # （市場部完成海報保留），由買手按意見修改並重新確認，再由組長確認。
                progress = round_progress(db, row, roster=roster)
                stage, round_no = progress['current'], progress['round']
                stale_click(expect, round_no, stage)
                if stage not in ('leads', 'supervisor') or not may_confirm_stage(stage, user, progress):
                    raise HTTPException(403, '只有目前負責確認的採購組長或採購主管可以退回')
                db.execute("DELETE FROM round_confirms WHERE campaign_id=? AND round=? AND stage<>'design'", (campaign_id, round_no))
                db.execute('DELETE FROM review_signoffs WHERE campaign_id=? AND round=?', (campaign_id, round_no))
                # 退回本身會寄電郵給買手；買手重新確認後才通知組長（stage_notified 記為買手一步）。
                updates = {'stage_notified': f'{round_no}:buyers', 'sendback_round': round_no,
                           'sendback_digest': version.get('contentDigest') if version else None}
                comment = f"第 {round_no} 輪{STAGE_NAMES[stage]}退回：{comment}"[:500]
                sent_back = round_no
            elif action == 'final_approve':
                if not version or not version['hasPoster']:
                    raise HTTPException(409, '最新版本沒有海報預覽')
                # 付印內容須與任務的活動表一致：活動日期及門店必須相同；更換活動表後未按新表修改的海報不可批核。
                # 其他差異（例如買手核對時改了價錢）列出，最終審批人確認已核對後才可批核（記入任務記錄）。
                project = latest_project(campaign_id)
                strict = campaign_mismatch(row, project)
                if strict or row['sheet_pending']:
                    problems = list(dict.fromkeys(strict + (sheet_mismatch(campaign_id, project, db) if row['sheet_pending'] else [])))
                    raise HTTPException(409, {'code': 'campaign_mismatch', 'differences': problems[:30],
                                              'message': '海報與活動表不一致，不能最終確認（須先改正海報，可按「要求修改」交回市場部）：' + '；'.join(problems[:5])})
                differences = sheet_mismatch(campaign_id, project, db) if project else []
                if differences and not acknowledge:
                    raise HTTPException(409, {'code': 'sheet_differences', 'differences': differences[:30],
                                              'message': f'海報與活動表有 {len(differences)} 項差異，請核對後確認批核：' + '；'.join(differences[:5])})
                if differences:
                    comment = '；'.join(filter(None, [comment, '已核對與活動表的差異：' + '；'.join(differences[:10])]))[:500]
                after, updates = 'approved', {'confirmed_by': user['username'], 'confirmed_by_name': user['name'], 'confirmed_at': now()}
            elif action == 'final_reject':
                # 退回第二輪：組長、採購主管及市場部須重新確認（已確認的買手保留）。
                db.execute("DELETE FROM round_confirms WHERE campaign_id=? AND round=2 AND stage<>'buyers'", (campaign_id,))
                # The passed deadline would lock it again at once; 採購 can set a new one in 審批設定.
                after, updates = 'revising', {'lock_at': None, 'changes_digest': version.get('contentDigest') if version else None}
            elif action == 'set_final':
                approver, approver_name = final_approver_choice(final_approver)
                updates = {'final_approver': approver, 'final_approver_name': approver_name}
                if lock_at is not None:   # '' clears the deadline; absent leaves it unchanged
                    lock = parse_moment(lock_at)
                    updates['lock_at'] = lock.isoformat() if lock else None
                comment = comment or (f'最終審批人：{approver_name}' if approver else '不指定最終審批人（由市場部主管最終批核）')
            elif action == 'return':
                after = 'returned'
            elif action == 'resubmit':
                # 市場部開始製作海報後不可中途更換活動表：請市場部「退回採購」，再重新提交（流程由第一輪重新開始）。
                if before not in ('returned', 'submitted') and version and version.get('hasPoster'):
                    raise HTTPException(409, '海報已在製作：如需更換活動表，請市場部先「退回採購」，再重新提交活動表')
                if sheet:
                    data, filename = sheet
                    if is_price_sheet(data, filename):
                        kind, data, filename, info = price_sheet_for_task(db, campaign_id, row['name'], data, filename)
                    else:
                        kind, data, filename, info = sheet_parts(data, filename)[0]
                    db.execute('INSERT INTO workflow_sheets VALUES(?,?,?,?,?,?) ON CONFLICT(campaign_id) DO UPDATE SET filename=excluded.filename,'
                               'kind=excluded.kind,data=excluded.data,uploaded_by=excluded.uploaded_by,uploaded_at=excluded.uploaded_at',
                               (campaign_id, filename, kind, data, user['username'], now()))
                    updates = {k: info[k] for k in ('name', 'start', 'end', 'stores', 'product_count')}
                after = 'submitted' if before in ('returned', 'submitted') else before
                if version and version.get('hasPoster'):
                    # 退回後重新提交，而海報已做過：保留海報，由第一輪重新開始；之前的確認及逐件核對全部作廢，
                    # 海報須按新活動表修改（內容與新表相符）才可再確認。
                    updates.update(changes_digest=version.get('contentDigest'), sheet_pending=now(), review_round=0,
                                   sendback_round=None, sendback_digest=None, stage_notified=None)
                    db.execute('DELETE FROM round_confirms WHERE campaign_id=?', (campaign_id,))
                    db.execute('DELETE FROM review_signoffs WHERE campaign_id=?', (campaign_id,))
                    comment = comment or '採購重新提交了活動表：海報保留，請按新活動表修改後由第一輪重新確認'
                if sheet:
                    comment = with_reminders(comment, info)
            elif action == 'cancel':
                after = 'cancelled'
            elif action == 'review':
                raise HTTPException(422, '請直接開啟核對頁')
            elif action == 'reopen':
                # 重新開啟後內容可能改動：再交採購核對一輪（第二輪），之後交最終確認。
                after, updates = 'in_design', {'confirmed_by': None, 'confirmed_by_name': None, 'confirmed_at': None, 'lock_at': None,
                                               'review_round': min(row['review_round'] or 0, MAX_ROUNDS - 1),
                                               'sendback_round': None, 'sendback_digest': None, 'stage_notified': None}
                # 重新開啟：上次批核前各輪的確認及逐件核對全部作廢，由第一輪「市場部完成海報」重新開始。
                db.execute('DELETE FROM round_confirms WHERE campaign_id=?', (campaign_id,))
                db.execute('DELETE FROM review_signoffs WHERE campaign_id=?', (campaign_id,))
            elif action == 'export':
                pass   # recorded for audit; the file itself is served by /print
            elif action == 'edit':
                raise HTTPException(422, '請直接開啟編輯頁')
            else:
                raise HTTPException(422, '未知操作')
            updates['status'], updates['updated_at'] = after, now()
            db.execute('UPDATE workflow SET ' + ','.join(f'{k}=?' for k in updates) + ' WHERE campaign_id=?', (*updates.values(), campaign_id))
            event(db, campaign_id, user, action, before, after, comment, version['sequence'] if version else None)
            if after == 'approved' and before != 'approved':
                approved_digest = version.get('digest') if version else None
            reopened = action == 'reopen'
    finally:
        db.close()
    if approved_digest is not None:
        stamp_confirmation(campaign_id, user['username'], approved_digest)
    if reopened:
        unstamp_confirmation(campaign_id)
    mail = announce_send_back(campaign_id, sent_back, comment, recipients) if sent_back else None
    confirmation = action in ('confirm_round', 'confirm_buyer', 'final_approve')
    notice = None
    if confirmation and after in ('final_review', 'approved'):
        notice = announce(campaign_id, after, comment) if notify_next is not False else 'skipped'
    elif confirmation:
        notice = announce_stage(campaign_id, round_started=after == 'revising' and before != after,
                                enabled=notify_next is not False, buyer=action == 'confirm_buyer' and notify_next is True)
    elif after != before:
        announce(campaign_id, after, comment)
        announce_stage(campaign_id)
    result = get_item(campaign_id, user)
    if confirmation:
        result['nextMail'] = notice or 'not_applicable'
    if action == 'export':
        result['version'] = version  # 印刷只取交易內核對過的版本，避免重新開啟後拿到新草稿。
    if mail is not None:
        result['mail'] = mail   # 退回的電郵是否已交發送（頁面按此提示，不按勾選人數）
    return result


def unstamp_confirmation(campaign_id):
    """A reopened poster is no longer approved; clearing the archive stamp lets it be submitted again unchanged."""
    db = archive_db()
    try:
        db.execute('UPDATE versions SET confirmed_by=NULL WHERE campaign_id=?', (campaign_id,))
        db.commit()
    finally:
        db.close()


def stamp_confirmation(campaign_id, username, digest=None):
    """Record the approver on the latest archived poster. Workflow approval is the process record;
    this keeps the archive column used by the archive screens in agreement."""
    db = archive_db()
    try:
        row = db.execute('SELECT id, digest, confirmed_by, poster_hash FROM versions WHERE campaign_id=? ORDER BY sequence DESC LIMIT 1', (campaign_id,)).fetchone()
        if not row or not row['poster_hash'] or row['confirmed_by']:
            return
        # Autosaves update the latest row in place, so compare content (digest), not the sequence number.
        if digest is not None and row['digest'] != digest:
            return  # the content changed after the approval; it has not been reviewed
        db.execute('UPDATE versions SET confirmed_by=? WHERE id=?', (username, row['id']))
        db.commit()
    finally:
        db.close()


def after_version_saved(campaign_id, version, user, confirmed=False, stored=True):
    """Keep the workflow in step with editor saves (called after every archive save).
    Approval happens only in the workflow (採購 review, final approval), never by saving."""
    if not stored:
        announce_stage(campaign_id)   # 只更新了海報預覽（內容相同）：第一張預覽即可通知組長確認
        return
    db = connect()
    try:
        with db:
            # Lock before reading so a concurrent action (cancel, return…) cannot be overwritten.
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
            if not row:
                return
            stamp, status = now(), row['status']
            if status == 'submitted':
                db.execute('UPDATE workflow SET status=?,assignee=COALESCE(assignee,?),assignee_name=COALESCE(assignee_name,?),updated_at=? WHERE campaign_id=?',
                           ('in_design', user['username'], user['name'], stamp, campaign_id))
                event(db, campaign_id, user, 'claim', status, 'in_design', '開始編輯海報', version['sequence'])
            elif status in ('in_design', 'revising'):
                # 確認後內容再有修改：已確認的買手及「市場部完成海報」保留，組長、採購主管及市場部須重新確認。
                cleared = db.execute("DELETE FROM round_confirms WHERE campaign_id=? AND round=? AND stage NOT IN ('buyers','design')",
                                     (campaign_id, ROUND_OF[status])).rowcount
                db.execute('UPDATE workflow SET updated_at=? WHERE campaign_id=?', (stamp, campaign_id))
                if cleared:
                    event(db, campaign_id, user, 'edited_after_confirm', status, status,
                          f"內容已改為 V{version.get('revision')}：組長、採購主管及市場部須重新確認（改了甚麼見修改記錄）", version['sequence'])
            elif status == 'pur_review' and 'edit' not in user['permissions'] and 'admin' not in user['permissions']:
                # 採購在核對模式修改文字／價錢：仍在核對中（修改已記入修改記錄）。
                db.execute('UPDATE workflow SET updated_at=? WHERE campaign_id=?', (stamp, campaign_id))
            elif status == 'pur_review':
                # Editing while 採購 is reviewing takes the POP back to 市場部; it must be submitted again.
                db.execute('UPDATE workflow SET status=?,updated_at=? WHERE campaign_id=?', ('in_design', stamp, campaign_id))
                event(db, campaign_id, user, 'edited_after_confirm', status, 'in_design', '審核期間內容有修改，需重新提交審核', version['sequence'])
            else:
                db.execute('UPDATE workflow SET updated_at=? WHERE campaign_id=?', (stamp, campaign_id))
    finally:
        db.close()
    clear_sheet_pending(campaign_id, user, version)
    announce_stage(campaign_id)


def clear_sheet_pending(campaign_id, user, version):
    """更換活動表後，保存的海報與新活動表相符（活動資料、每件商品及價錢）才解除「待按新表修改」。
    只寫入 sheetImportedAt 等記錄、內容沒有按新表修改的保存不會解除。"""
    db = connect()
    try:
        row = db.execute('SELECT sheet_pending, status FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
        if not row or not row['sheet_pending'] or row['status'] not in ('in_design', 'revising'):
            return
        if sheet_mismatch(campaign_id, db=db):
            return
        with db:
            db.execute('UPDATE workflow SET sheet_pending=NULL WHERE campaign_id=? AND sheet_pending=?', (campaign_id, row['sheet_pending']))
            event(db, campaign_id, user, 'save', row['status'], row['status'], '海報已按新活動表修改，可重新確認', version.get('sequence'))
    finally:
        db.close()


def campaign_deleted(campaign_id, user):
    """A deleted campaign can no longer be saved or printed, so its workflow item (approved ones too) is cancelled."""
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT status FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
            # 已批核的任務亦取消：存檔刪除後海報已無法下載印刷，不可仍顯示「已批核」。
            if not row or row['status'] == 'cancelled':
                return
            db.execute('UPDATE workflow SET status=?,updated_at=? WHERE campaign_id=?', ('cancelled', now(), campaign_id))
            event(db, campaign_id, user, 'cancel', row['status'], 'cancelled',
                  '活動存檔已刪除（已批核的海報亦無法再下載）' if row['status'] == 'approved' else '活動存檔已刪除')
    finally:
        db.close()


# ---- Notices: who must act next ---------------------------------------------------------------

NEXT_STEP = {
    'submitted': ('新海報申請', '採購已提交活動表，請市場部接手製作 POP。'),
    'in_design': ('海報製作中', '請市場部完成 POP 並生成海報預覽；之後由採購組長、採購主管及市場部依次確認（第一輪）。'),
    'pur_review': ('待採購核對', '市場部已提交 POP：請各買手逐件核對（可直接改文字及價錢、在海報上標記意見），全部核對後由採購主管提交。'),
    'revising': ('需要修改', '請市場部按意見修改海報並重新生成預覽；之後採購組長、採購主管及市場部須重新確認。'),
    'final_review': ('待最終確認', '採購已完成兩輪核對，POP 已鎖定，請市場部主管作最終確認。'),
    'approved': ('已批核，可印刷', 'POP 已最終批核，市場部可匯出檔案給印刷商，倉務可按 POP 種類匯出印刷。'),
    'returned': ('活動表被退回', '市場部退回了活動表，請修正後重新提交。'),
    'cancelled': ('申請已取消', '此海報申請已取消。'),
}


def recipients(row, status):
    """(usernames, roles) responsible for the next step."""
    marketing = ([row['assignee']], ()) if row['assignee'] else ((), ('marketing',))
    return {'submitted': marketing, 'in_design': marketing, 'revising': marketing,
            # 所有買手逐件核對，採購主管提交。
            'pur_review': ([row['created_by'], *people_list('POSTER_PURCHASE_SUPERVISORS', 'Patrick Chan')], ('purchaser',)),
            'returned': ([row['created_by']], ()),
            'final_review': ([row['final_approver']], ()) if row['final_approver'] else (people_list('POSTER_MARKETING_SUPERVISORS', 'Avis Got'), ()),
            'approved': ([row['assignee'], row['created_by']], ('warehouse',)),
            'cancelled': ([row['assignee'], row['created_by']], ())}.get(status, ((), ()))


def queue_notice(usernames, roles, subject, body):
    to = notify.addresses(usernames, roles)
    if not to:
        return 'no_address'
    return 'queued' if notify.send(to, subject, body) else 'failed'


def announce(campaign_id, status, comment=''):
    if not notify.configured():
        return 'disabled'
    try:
        db = connect()
        try:
            row = db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
        finally:
            db.close()
        if not row or row['status'] != status:
            return
        title, text = NEXT_STEP.get(status, (STATUS_NAMES.get(status, status), ''))
        usernames, roles = recipients(row, status)
        body = f"{row['code']} {row['name']}\n活動：{row['start']} 至 {row['end']} · {row['stores']}\n\n{text}"
        if comment:
            body += f'\n\n備註／意見：{comment}'
        if notify.link(campaign_id):
            body += f'\n\n開啟：{notify.link(campaign_id)}'
        return queue_notice(usernames, roles, f"[海報] {title}：{row['code']} {row['name']}", body)
    except Exception:
        logger.exception('workflow notice failed for %s', campaign_id)
        return 'failed'


STAGE_NOTICE = {
    'design': ('待市場部完成海報', '請市場部按意見修改海報並生成預覽，再按「確認（市場部完成海報）」交採購確認。'),
    'leads': ('待採購組長確認', '海報預覽已就緒：請各買手核對商品、價格並按「買手確認」，再由採購組長按「確認（採購組長確認）」。'),
    'supervisor': ('待採購主管確認', '採購組長已確認：請採購主管核對後按「確認（採購主管確認）」。'),
    'marketing': ('待市場部確認', '採購已確認：請市場部核對後按「確認（市場部確認）」。'),
}


def next_actor(row):
    """(標題, 說明, 用戶名, 角色)：目前要處理此任務的人。每輪確認中按輪到的一步（例如採購組長），其餘按狀態。"""
    db = connect()
    try:
        stage = (round_progress(db, row) or {}).get('current') if row['status'] in ROUND_OF else None
    finally:
        db.close()
    if stage in STAGE_NOTICE:
        return (*STAGE_NOTICE[stage], *stage_recipients(row, stage))
    return (*NEXT_STEP.get(row['status'], ('', '')), *recipients(row, row['status']))


def stage_recipients(row, stage):
    if stage == 'leads':   # 組長確認；買手同時核對（買手確認只作記錄）
        return [row['created_by'], *people_list('POSTER_PURCHASE_LEADS', LEADS_DEFAULT)], ('purchaser',)
    if stage == 'supervisor':
        return people_list('POSTER_PURCHASE_SUPERVISORS', 'Patrick Chan'), ()
    return ([row['assignee']], ()) if row['assignee'] else ((), ('marketing',))   # design、marketing


def announce_stage(campaign_id, round_started=False, *, enabled=True, buyer=False):
    """每輪確認：輪到誰就電郵誰（組長及買手 → 採購主管 → 市場部）。須已有海報預覽；同一輪同一步只寄一次，
    內容修改令確認重來（回到組長）時再寄。"""
    if enabled and not notify.configured():
        return 'disabled'
    try:
        roster = buyer_roster()
        version = latest_versions([campaign_id]).get(campaign_id)
        db = connect()
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                row = db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
                if not row or row['status'] not in ('in_design', 'revising', 'pur_review'):
                    return
                progress = round_progress(db, row, roster=roster)
                stage, key = progress['current'], f"{progress['round']}:{progress['current']}"
                # 「市場部完成海報」只在新一輪開始時通知（開始製作、退回修改已有狀態通知）；其餘各步須已有海報預覽。
                if stage == 'design' and not round_started or stage != 'design' and (not version or not version['hasPoster']):
                    return
                if stage not in STAGE_NOTICE:
                    return
                if row['stage_notified'] == key and not buyer:
                    return 'already'
                if not enabled:
                    # Do not re-send a declined stage notification on the next preview save.
                    db.execute('UPDATE workflow SET stage_notified=? WHERE campaign_id=?', (key, campaign_id))
                    return 'skipped'
                title, text = STAGE_NOTICE[stage]
                usernames, roles = stage_recipients(row, stage)
                if buyer and stage == 'leads':
                    usernames, roles = people_list('POSTER_PURCHASE_LEADS', LEADS_DEFAULT), ()
                    text = '買手已確認商品，請採購組長核對海報並確認。'
                body = f"{row['code']} {row['name']}\n活動：{row['start']} 至 {row['end']} · {row['stores']}\n\n第 {progress['round']} 輪：{text}"
                if notify.link(campaign_id):
                    body += f'\n\n開啟：{notify.link(campaign_id)}'
                result = queue_notice(usernames, roles, f"[海報] 第 {progress['round']} 輪{title}：{row['code']} {row['name']}", body)
                if result == 'queued':
                    db.execute('UPDATE workflow SET stage_notified=? WHERE campaign_id=?', (key, campaign_id))
                return result
        finally:
            db.close()
    except Exception:
        logger.exception('stage notice failed for %s', campaign_id)
        return 'failed'


def buyer_emails():
    """所有買手及其電郵（電郵來自內聯網登入資料；未登入過的買手沒有電郵）。"""
    with auth_database() as adb:
        known = [dict(r) for r in adb.execute("SELECT username, name, email FROM known_users WHERE email<>''")]
    result = []
    for b in all_buyers():
        hit = next((k for k in known if same_person(k, b)), None)
        result.append({'name': b['name'], 'username': b['username'], 'email': hit['email'] if hit else ''})
    return result


def send_back_recipients(user, campaign_id):
    """退回對話框的收件人名單（只限可退回的組長／採購主管查看）。"""
    if not (is_purchase_lead(user) or is_pur_supervisor(user)):
        raise HTTPException(403, '只有採購組長或採購主管可以退回')
    return {'buyers': buyer_emails()}


def announce_send_back(campaign_id, round_no, comment, recipients=None):
    """組長／採購主管退回：電郵通知所選的買手（recipients：電郵，只接受買手名單內的；未指定＝所有採購）。
    返回 {'queued': 交發送的人數, 'error': 未能發送的原因或 None}：電郵在背景發送，退回本身不受影響。"""
    if not notify.configured():
        return {'queued': 0, 'error': '未設定電郵（SMTP），沒有發送通知'}
    try:
        db = connect()
        try:
            row = db.execute('SELECT * FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
        finally:
            db.close()
        body = (f"{row['code']} {row['name']}\n活動：{row['start']} 至 {row['end']} · {row['stores']}\n\n{comment}\n\n"
                f"請買手按意見修改海報上的文字／價錢／圖片，再按「買手確認」，之後由採購組長重新確認。")
        if notify.link(campaign_id):
            body += f'\n\n開啟：{notify.link(campaign_id)}'
        if recipients is None:
            to = notify.addresses([row['created_by'], *people_list('POSTER_PURCHASE_LEADS', LEADS_DEFAULT)], ('purchaser',))
        else:
            allowed = {b['email'].casefold(): b['email'] for b in buyer_emails() if b['email']}
            to = sorted({allowed[e.casefold()] for e in recipients if isinstance(e, str) and e.casefold() in allowed})
        if not to:
            return {'queued': 0, 'error': None}
        if not notify.send(to, f"[海報] 第 {round_no} 輪退回買手修改：{row['code']} {row['name']}", body):
            return {'queued': 0, 'error': '電郵未能排入發送，請另行通知買手'}
        return {'queued': len(to), 'error': None}
    except Exception:
        logger.exception('send-back notice failed for %s', campaign_id)
        return {'queued': 0, 'error': '電郵發送失敗，請另行通知買手'}


LOCK_NOTICE_HOURS = float(os.environ.get('POSTER_LOCK_REMINDER_HOURS', '24'))


def remind_before_lock(stamp=None):
    """Once per deadline, email whoever must act before 審批截止 locks the POP (within the next 24 hours).
    Recorded as reminded only after the email was accepted, so a failed send is retried on the next check."""
    stamp = stamp or datetime.now(timezone.utc)
    db = connect()
    try:
        rows = [r for r in db.execute("SELECT * FROM workflow WHERE lock_at IS NOT NULL AND status IN ('in_design','revising','pur_review') "
                                      "AND (lock_reminded IS NULL OR lock_reminded<>lock_at)")
                if 0 < (parse_moment(r['lock_at']) - stamp).total_seconds() <= LOCK_NOTICE_HOURS * 3600]
    finally:
        db.close()
    if not notify.configured():
        return 0
    sent = 0
    for row in rows:
        try:
            title, text, usernames, roles = next_actor(row)
            moment = parse_moment(row['lock_at']).astimezone().strftime('%Y-%m-%d %H:%M')
            body = (f"{row['code']} {row['name']} 將於 {moment} 到達審批截止時間；到時海報會自動鎖定，不能再修改。"
                    f"目前狀態：{STATUS_NAMES[row['status']]}。\n\n{text}"
                    + (f"\n\n開啟：{notify.link(row['campaign_id'])}" if notify.link(row['campaign_id']) else ''))
            if not notify.deliver_now(notify.addresses(usernames, roles), f"[海報即將鎖定] {row['code']} {row['name']}", body):
                continue
            db = connect()
            try:
                with db:
                    db.execute('UPDATE workflow SET lock_reminded=? WHERE campaign_id=? AND lock_at=?', (row['lock_at'], row['campaign_id'], row['lock_at']))
            finally:
                db.close()
            sent += 1
        except Exception:
            logger.exception('lock reminder failed for %s', row['campaign_id'])
    return sent


def remind_overdue():
    """Once a day, email whoever holds an item past its 希望完成 date (only marked after a successful send)."""
    today = date.today().isoformat()
    db = connect()
    try:
        rows = list(db.execute("SELECT * FROM workflow WHERE due_date IS NOT NULL AND due_date<? AND status NOT IN ('approved','cancelled') "
                               "AND (reminded_on IS NULL OR reminded_on<>?)", (today, today)))
    finally:
        db.close()
    sent = 0
    for row in rows:
        try:
            title, text, usernames, roles = next_actor(row)
            body = (f"{row['code']} {row['name']} 已超過希望完成日期 {row['due_date']}，目前狀態：{STATUS_NAMES[row['status']]}。\n\n{text}"
                    + (f"\n\n開啟：{notify.link(row['campaign_id'])}" if notify.link(row['campaign_id']) else ''))
            if not notify.deliver_now(notify.addresses(usernames, roles), f"[海報逾時] {row['code']} {row['name']}", body):
                continue
            db = connect()
            try:
                with db:
                    db.execute('UPDATE workflow SET reminded_on=? WHERE campaign_id=?', (today, row['campaign_id']))
            finally:
                db.close()
            sent += 1
        except Exception:
            logger.exception('overdue reminder failed for %s', row['campaign_id'])
    return sent


def background_loop(stop, interval=600):
    """Deadline locks and overdue / submission reminders, independent of anyone opening the page."""
    while not stop.wait(interval):
        try:
            enforce_deadlines()
            if notify.configured():
                remind_overdue()
                remind_before_lock()
                remind_activity_deadlines()   # 推廣週期日曆的採購交表日期
        except Exception:
            logger.exception('workflow background check failed')


def start_background():
    stop = threading.Event()
    threading.Thread(target=background_loop, args=(stop,), name='workflow-deadlines', daemon=True).start()
    return stop


def poster_image(campaign_id, width, version=None):
    version = version or latest_versions([campaign_id]).get(campaign_id)
    if not version or not version['hasPoster']:
        raise HTTPException(404, '尚未生成海報')
    db = archive_db()
    try:
        row = db.execute('SELECT a.data FROM versions v JOIN assets a ON v.poster_hash=a.hash WHERE v.id=? AND v.digest=?',
                         (version['versionId'], version['digest'])).fetchone()
    finally:
        db.close()
    if not row:
        raise HTTPException(409, '海報版本已更新，請重新載入後再下載')
    if not width:
        return row['data'], 'image/png'
    with Image.open(io.BytesIO(row['data'])) as image:
        image = image.convert('RGB')
        image.thumbnail((max(80, min(width, 1600)), max(80, min(width, 1600)*2)))
        output = io.BytesIO()
        image.save(output, 'JPEG', quality=82)
    return output.getvalue(), 'image/jpeg'


PAPERS_MM = {'a4': (210, 297), 'a3': A3_PAGE}
# 印表機印不到的紙邊（A3 紙左右各 4 mm、上下各 7 mm）；海報縮小放入可印範圍，與編輯器的 PDF 匯出（src/print-pdf.js PRINT_MARGIN_MM）一致。
PRINT_MARGIN_MM = (4, 7)
MAX_MARGIN_SHARE = 0.05   # 原尺寸頁面的白框每邊最多佔頁面該方向 5%（A3／A4 不受影響）


def a3_print_png(data):
    """保留已批核的像素，只校正舊 PNG 可能缺失或錯誤的紙張尺寸標記。"""
    import struct
    import zlib
    width, height = struct.unpack_from('>II', data, 16)
    density = struct.pack('>IIB', round(width * 1000 / A3_PAGE[0]), round(height * 1000 / A3_PAGE[1]), 1)
    chunk = b'pHYs' + density
    replacement = struct.pack('>I', len(density)) + chunk + struct.pack('>I', zlib.crc32(chunk))
    pos = 33  # PNG 簽名及 IHDR 之後；pHYs 如有，必須在首個 IDAT 前。
    while data[pos+4:pos+8] != b'IDAT':
        length, kind = struct.unpack_from('>I4s', data, pos)
        end = pos + length + 12
        if kind == b'pHYs':
            return data if data[pos:end] == replacement else data[:pos] + replacement + data[end:]
        pos = end
    return data[:pos] + replacement + data[pos:]


def poster_pdf(png, paper=None, margin_mm=PRINT_MARGIN_MM, lossless=False):
    """Wrap the approved PNG in a one-page PDF; page size is the paper, or the poster size from the PNG's recorded DPI,
    and the poster is shrunk into the area inside the printer's white margin, centred."""
    with Image.open(io.BytesIO(png)) as image:
        dpi = float((image.info.get('dpi') or (150, 150))[0]) or 150
        if not 72 <= dpi <= 1800:
            dpi = 150
        width, height = image.size
        flat = Image.new('RGB', image.size, 'white')
        rgba = image.convert('RGBA')
        flat.paste(rgba, mask=rgba.getchannel('A'))
    # 印刷級：無損壓縮（FlateDecode，與 PNG 相同像素），檔案較大；一般：JPEG 95。
    if lossless:
        import zlib
        jpeg, image_filter = zlib.compress(flat.tobytes(), 6), '/FlateDecode'
    else:
        jpeg = io.BytesIO()
        flat.save(jpeg, 'JPEG', quality=95, subsampling=0)
        jpeg, image_filter = jpeg.getvalue(), '/DCTDecode'
    w, h = width*72/dpi, height*72/dpi
    page_w, page_h = (v*72/25.4 for v in PAPERS_MM[paper]) if paper else (w, h)
    mx, my = (v*72/25.4 for v in margin_mm)
    # 小海報（例如 200×200 px @ 600 DPI＝8.47 mm）扣去固定上下 14 mm 會令縮放為負數（PDF 圖片倒轉 180°）：
    # 原尺寸頁面時白框按頁面比例縮小，海報仍保持約原尺寸；指定紙張時白框固定，放不下即拒絕。
    if not paper:
        mx, my = min(mx, page_w*MAX_MARGIN_SHARE), min(my, page_h*MAX_MARGIN_SHARE)
    k = min((page_w-2*mx)/w, (page_h-2*my)/h)
    if not k > 0:
        raise HTTPException(422, '列印白框大於紙張')
    x, y, w, h = (page_w-w*k)/2, (page_h-h*k)/2, w*k, h*k
    content = f'q {w:.4f} 0 0 {h:.4f} {x:.4f} {y:.4f} cm /Im0 Do Q\n'.encode()
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
               f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {page_w:.4f} {page_h:.4f}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>'.encode(),
               f'<< /Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter {image_filter} /Length {len(jpeg)} >>\nstream\n'.encode()+jpeg+b'\nendstream',
               f'<< /Length {len(content)} >>\nstream\n'.encode()+content+b'endstream']
    out, offsets = bytearray(b'%PDF-1.4\n'), []
    for index, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f'{index} 0 obj\n'.encode()+body+b'\nendobj\n'
    xref = len(out)
    out += f'xref\n0 {len(objects)+1}\n0000000000 65535 f \n'.encode()+b''.join(f'{o:010d} 00000 n \n'.encode() for o in offsets)
    out += f'trailer\n<< /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode()
    return bytes(out)


def export_csv(user):
    # 「processing」＝第一輪＋第二輪（舊連結用），不可再逐分頁合併，否則未完成任務重複；每個任務只列一次。
    rows, seen = [], set()
    for tab in ('round1', 'round2', 'done'):
        for i in list_items(user, tab)['items']:
            if i['campaign_id'] not in seen:
                seen.add(i['campaign_id'])
                rows.append(i)
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(['編號', '海報編號', '活動名稱', '活動開始', '活動結束', '適用門店', '商品數', '狀態', '重要性', '期限', '提交人', '市場部負責人',
                     '審核輪數', '最終審批人', '審批截止', '批核人', '批核時間', '最後更新', '最新版本'])
    for i in rows:
        writer.writerow([i['code'], i.get('pop_code') or '', i['name'], i['start'], i['end'], i['stores'], i['product_count'], i['statusName'], i['priorityName'],
                         i['due_date'] or '', i['created_by_name'], i['assignee_name'] or '', i.get('review_round') or 0,
                         i.get('final_approver_name') or '', i.get('lock_at') or '', i['confirmed_by_name'] or '',
                         i['confirmed_at'] or '', i['updated_at'], (i['version'] or {}).get('sequence', '')])
    return ('﻿' + output.getvalue()).encode('utf-8')


async def read_body(request, limit):
    data = bytearray()
    async for chunk in request.stream():
        if len(data)+len(chunk) > limit:
            raise HTTPException(413, '檔案過大')
        data.extend(chunk)
    return bytes(data)


@router.get('')
def workflow_list(request: Request, tab: str = 'processing', q: str = ''):
    return list_items(request.state.user, tab, q[:100])


@router.get('/export')
def workflow_export(request: Request):
    return Response(export_csv(request.state.user), media_type='text/csv; charset=utf-8',
                    headers={'Content-Disposition': "attachment; filename*=UTF-8''" + quote(f'海報製作流程-{datetime.now():%Y%m%d}.csv')})


@router.post('')
async def workflow_create(request: Request, filename: str, priority: str = 'normal', due: str = '', note: str = '',
                          final_approver: str = '', lock_at: str = '', activity: str = '', material: str = ''):
    user = require(request, 'submit')
    if priority not in PRIORITIES:
        raise HTTPException(422, '重要性不正確')
    if due:
        try:
            datetime.strptime(due, '%Y-%m-%d')
        except ValueError as exc:
            raise HTTPException(422, '期限日期格式不正確') from exc
    data = await read_body(request, MAX_SHEET)
    if not data:
        raise HTTPException(422, '請上傳活動表')
    key = request.headers.get('idempotency-key') or None
    if key is not None and not re.fullmatch(r'[A-Za-z0-9-]{8,64}', key):
        raise HTTPException(422, '提交識別格式不正確')
    return await run_in_threadpool(create, user, data, filename[:200], priority, due or None, note[:500], final_approver or None, lock_at or None,
                                   activity or None, material or None, key)


@router.post('/check')
async def workflow_check(request: Request, filename: str):
    """採購 checks the activity sheet before submitting: every error and likely omission, by row and column."""
    user = require(request, 'submit')
    data = await read_body(request, MAX_SHEET)
    if not data:
        raise HTTPException(422, '請選擇活動表')
    if is_price_sheet(data, filename):
        return await run_in_threadpool(check_price_sheet_draft, user, data, filename)
    kind = sheet_kind(filename)
    return await run_in_threadpool(check_campaign, data, kind, MAX_SLOTS)


@router.post('/check/fix')
async def workflow_check_fix(request: Request, filename: str):
    """Write 採購's corrections into the sheet and check it again; the corrected file comes back for download and submission."""
    require(request, 'submit')
    kind = sheet_kind(filename)
    try:
        body = json.loads(await read_body(request, MAX_SHEET * 2) or b'{}')
        data = base64.b64decode(body['sheet'], validate=True)
        edits = body['edits']
    except (ValueError, KeyError, TypeError) as exc:
        raise HTTPException(422, '資料格式不正確') from exc
    if not data or len(data) > MAX_SHEET:
        raise HTTPException(413, '活動表不可為空，且不得超過 5 MB')
    fixed = await run_in_threadpool(apply_edits, data, kind, edits)
    result = await run_in_threadpool(check_campaign, fixed, kind, MAX_SLOTS)
    return {'sheet': base64.b64encode(fixed).decode(), 'check': result}


@router.get('/roles')
def workflow_roles(request: Request):
    if 'admin' not in request.state.user['permissions']:
        raise HTTPException(403, '只有管理員可以查看流程角色設定')
    return role_settings()


@router.put('/roles')
async def workflow_roles_save(request: Request):
    body = json.loads(await read_body(request, 16384) or b'{}')
    return await run_in_threadpool(save_role_settings, request.state.user, body)


@router.get('/{campaign_id}')
def workflow_item(campaign_id: str, request: Request):
    return get_item(campaign_id, request.state.user)


def purge_items(user, ids):
    """管理員徹底刪除任務（測試資料清理）：任務、活動表、處理及核對記錄、存檔版本；圖片素材按原有延後清理處理。"""
    if 'admin' not in user['permissions']:
        raise HTTPException(403, '只有管理員可以刪除任務')
    if not isinstance(ids, list) or not ids or len(ids) > 1000 or not all(isinstance(i, str) and i for i in ids):
        raise HTTPException(422, '請選擇要刪除的任務')
    deleted = versions = 0
    for campaign_id in dict.fromkeys(ids):
        db = connect()
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                for table in ('review_signoffs', 'review_comments', 'review_changes', 'workflow_events', 'workflow_sheets'):
                    db.execute(f'DELETE FROM {table} WHERE campaign_id=?', (campaign_id,))
                deleted += db.execute('DELETE FROM workflow WHERE campaign_id=?', (campaign_id,)).rowcount
        finally:
            db.close()
        versions += delete_campaign_versions(campaign_id, user['username'], missing_ok=True)
    return {'deleted': deleted, 'versions': versions, 'batches': purge_orphan_batches()}


def purge_orphan_batches():
    """已建立任務的改價表，其任務全部被管理員刪除後一併刪除：否則活動會一直留在「處理中」。
    仍有任務的改價表保留（任務清單的次序對應各張海報，不可改動）。"""
    db = connect()
    try:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='price_batches'").fetchone():
            return 0
        existing = {r['campaign_id'] for r in db.execute('SELECT campaign_id FROM workflow')}
        orphans = [r['id'] for r in db.execute("SELECT id, tasks FROM price_batches WHERE status='confirmed'")
                   if not any(t.get('campaign_id') in existing for t in json.loads(r['tasks'] or '[]'))]
        with db:
            db.executemany('DELETE FROM price_batches WHERE id=?', [(i,) for i in orphans])
        return len(orphans)
    finally:
        db.close()


@router.post('/purge')
async def workflow_purge(request: Request):
    user = require(request, 'admin', '只有管理員可以刪除任務')
    body = await json_body(request, 256 * 1024)
    return await run_in_threadpool(purge_items, user, body.get('ids'))


@router.post('/{campaign_id}/action')
async def workflow_action(campaign_id: str, request: Request):
    try:
        body = json.loads(await read_body(request, 32768) or b'{}')   # 退回時附上所選買手的電郵
        if not isinstance(body, dict):
            raise ValueError('body must be an object')
        for key in ('assignee', 'finalApprover', 'lockAt', 'stage', 'round', 'seen'):
            if body.get(key) is not None and not isinstance(body[key], str):
                raise ValueError(key)
        if 'notifyNext' in body and not isinstance(body['notifyNext'], bool):
            raise ValueError('notifyNext')
        recipients = body.get('recipients')
        if recipients is not None and not (isinstance(recipients, list) and len(recipients) <= 300 and all(isinstance(e, str) for e in recipients)):
            raise ValueError('recipients')
    except ValueError as exc:
        raise HTTPException(422, '資料格式不正確') from exc
    return await run_in_threadpool(act, request.state.user, campaign_id, str(body.get('action', '')), str(body.get('comment', '')),
                                   body.get('assignee'), None, body.get('finalApprover'), body.get('lockAt'),
                                   expect=(body.get('round'), body.get('stage')), seen=body.get('seen'), recipients=recipients,
                                   acknowledge=body.get('acknowledge') is True, notify_next=body.get('notifyNext'))


def set_pop(user, campaign_id, value):
    """MKT types the POP Code by hand (e.g. POP-4515); it must be unique and the POP must not be locked."""
    match = re.fullmatch(r'(?:POP-?)?([0-9]{1,7})(?:_([A-Z0-9-]{1,12}))?', (value or '').strip().upper().replace(' ', ''))
    if not match or not 1 <= int(match.group(1)) <= 9999999:
        raise HTTPException(422, 'POP Code 請填例如 POP-4515、4515 或 POP-4515_A3')
    pop_no, suffix = int(match.group(1)), match.group(2)
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT status,pop_no,pop_suffix FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
            if not row:
                raise HTTPException(404, '找不到此海報任務')
            if row['status'] in LOCKED:
                raise HTTPException(423, f"海報{STATUS_NAMES[row['status']]}，已鎖定不能更改 POP Code")
            if row['pop_no'] == pop_no and row['pop_suffix'] == suffix:
                return {'pop_code': pop_code(pop_no, suffix)}
            taken = db.execute('SELECT code FROM workflow WHERE pop_no=? AND campaign_id<>?', (pop_no, campaign_id)).fetchone()
            if taken:
                raise HTTPException(409, f"{pop_code(pop_no, suffix)} 已用於任務 {taken['code']}")
            db.execute('UPDATE workflow SET pop_no=?,pop_suffix=?,updated_at=? WHERE campaign_id=?', (pop_no, suffix, now(), campaign_id))
            event(db, campaign_id, user, 'set_pop', row['status'], row['status'],
                  f"POP Code：{pop_code(row['pop_no'], row['pop_suffix']) or '—'} → {pop_code(pop_no, suffix)}")
        return {'pop_code': pop_code(pop_no, suffix)}
    finally:
        db.close()


async def json_body(request, limit=4096):
    try:
        body = json.loads(await read_body(request, limit) or b'{}')
        if not isinstance(body, dict):
            raise ValueError('body')
        return body
    except ValueError as exc:
        raise HTTPException(422, '資料格式不正確') from exc


@router.post('/{campaign_id}/signoff')
async def workflow_signoff(campaign_id: str, request: Request):
    """買手逐件核對：{nodeId, signed, seen, round}."""
    body = await json_body(request)
    if not isinstance(body.get('nodeId'), str):
        raise HTTPException(422, '資料格式不正確')
    return await run_in_threadpool(sign_product, request.state.user, campaign_id, body['nodeId'],
                                   body.get('signed', True) is not False, body.get('seen'), body.get('round'))


@router.post('/{campaign_id}/comments')
async def workflow_comment(campaign_id: str, request: Request):
    """海報上的意見：{x, y（0–1）, text, nodeId?}."""
    body = await json_body(request)
    return await run_in_threadpool(add_comment, request.state.user, campaign_id, body.get('x'), body.get('y'), body.get('text'),
                                   body.get('nodeId') if isinstance(body.get('nodeId'), str) else None)


@router.post('/{campaign_id}/comments/{comment_id}/resolve')
async def workflow_resolve_comment(campaign_id: str, comment_id: int, request: Request):
    body = await json_body(request)
    return await run_in_threadpool(resolve_comment, request.state.user, campaign_id, comment_id, body.get('resolved', True) is not False)


@router.put('/{campaign_id}/pop')
async def workflow_pop(campaign_id: str, request: Request):
    user = require(request, 'edit', '只有市場部可以修改 POP Code')
    try:
        body = json.loads(await read_body(request, 1024) or b'{}')
        value = body.get('popCode') if isinstance(body, dict) else None
        if not isinstance(value, str):
            raise ValueError('popCode')
    except ValueError as exc:
        raise HTTPException(422, '資料格式不正確') from exc
    return await run_in_threadpool(set_pop, user, campaign_id, value)


def deliverable_item(request, campaign_id):
    user = request.state.user
    if not {'edit', 'print', 'admin'} & set(user['permissions']):
        raise HTTPException(403, '只有市場部或倉務可以下載')
    return get_item(campaign_id, user)


def attachment(data, media_type, filename):
    return Response(data, media_type=media_type, headers={'Content-Disposition': "attachment; filename*=UTF-8''" + quote(filename.replace('/', '／')),
                                                         'Cache-Control': 'no-store'})


@router.get('/{campaign_id}/images.zip')
def workflow_images(campaign_id: str, request: Request):
    """All product images in the layout, named by slot and library filename."""
    item = deliverable_item(request, campaign_id)
    return attachment(images_zip(campaign_id), 'application/zip', f"{item.get('pop_code') or item['code']} 商品圖片.zip")


@router.get('/{campaign_id}/final.xlsx')
def workflow_final_excel(campaign_id: str, request: Request):
    """最終確認版 Excel for POP production: image filename, item code, barcode, POP Code, country flag."""
    item = deliverable_item(request, campaign_id)
    return attachment(final_excel(campaign_id, item), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                      f"{item.get('pop_code') or item['code']} {item['name']} 最終確認版.xlsx")


@router.put('/{campaign_id}/sheet')
async def workflow_resubmit(campaign_id: str, request: Request, filename: str, note: str = ''):
    user = require(request, 'submit')
    data = await read_body(request, MAX_SHEET)
    return await run_in_threadpool(act, user, campaign_id, 'resubmit', note, None, (data, filename[:200]))


@router.post('/{campaign_id}/lock')
async def workflow_lock(campaign_id: str, request: Request):
    body = json.loads(await read_body(request, 1024) or b'{}')
    return await run_in_threadpool(take_lock, request.state.user, campaign_id, isinstance(body, dict) and body.get('force') is True)


@router.post('/{campaign_id}/unlock')
async def workflow_unlock(campaign_id: str, request: Request):
    return await run_in_threadpool(drop_lock, request.state.user, campaign_id)


@router.get('/{campaign_id}/sheet-compare')
def workflow_sheet_compare(campaign_id: str):
    return sheet_compare(campaign_id)


@router.get('/{campaign_id}/send-back-recipients')
def workflow_send_back_recipients(campaign_id: str, request: Request):
    return send_back_recipients(request.state.user, campaign_id)


@router.get('/{campaign_id}/sheet')
def workflow_sheet(campaign_id: str):
    db = connect()
    try:
        row = db.execute('SELECT * FROM workflow_sheets WHERE campaign_id=?', (campaign_id,)).fetchone()
    finally:
        db.close()
    if not row:
        raise HTTPException(404, '此申請沒有活動表')
    mime = 'text/csv' if row['kind'] == 'csv' else 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    return Response(row['data'], media_type=mime, headers={'Content-Disposition': "attachment; filename*=UTF-8''" + quote(row['filename'])})


@router.get('/{campaign_id}/poster')
def workflow_poster(campaign_id: str, width: int = 0):
    data, mime = poster_image(campaign_id, width)
    return Response(data, media_type=mime, headers={'Cache-Control': 'private, max-age=60'})


@router.get('/{campaign_id}/print')
def workflow_print(campaign_id: str, request: Request, format: str = 'png', paper: str = '', quality: str = ''):
    """Full-resolution approved poster for the printer or the warehouse; each export is recorded."""
    if format not in ('png', 'pdf'):
        raise HTTPException(422, '只支援 PNG 或 PDF')
    if paper and (format != 'pdf' or paper != 'a4'):
        raise HTTPException(422, '縮印紙張只支援 A4 PDF')
    item = act(request.state.user, campaign_id, 'export')
    data, _ = poster_image(campaign_id, 0, item['version'])
    if format == 'pdf':
        target_paper = paper or ('a3' if item.get('derived_from') else None)
        data = poster_pdf(data, target_paper, lossless=quality == 'lossless')
    elif item.get('derived_from'):
        data = a3_print_png(data)
    suffix = (f'_{paper.upper()}' if paper else '') + ('_印刷級' if quality == 'lossless' else '')
    filename = f"{item['code']} {item['name']}{suffix}.{format}".replace('/', '／')
    return Response(data, media_type='application/pdf' if format == 'pdf' else 'image/png', headers={'Content-Disposition': "attachment; filename*=UTF-8''" + quote(filename),
                                                           'Cache-Control': 'no-store'})
