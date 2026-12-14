"""宣傳物料模組及海報活動（市場部設定）。

物料：內置版式（A3 至優價、A2…）、舊式物料模組（尺寸、頂部橫幅、每行格數，編輯器當作恒常版式），
以及「海報模板」——上傳一張海報 PDF／圖片（有商品或空白底），市場部開啟任務時按模板自動換商品生成海報。
活動：市場部先建立活動及其需要的物料，採購再按活動提交商品 Excel（每種物料一個海報任務）。
"""
import io
import json
import logging
import os
import re
import sqlite3
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool

try:
    from .auth import require
    from . import notify, promo_calendar
except ImportError:
    from auth import require
    import notify
    import promo_calendar

router = APIRouter()
logger = logging.getLogger(__name__)
MAX_CALENDAR = 10 * 1024 * 1024
DUE_DAYS = 14                 # 任務列表提早兩星期列出待採購提交的活動
REMIND_DAYS = (7, 3, 1, 0)    # 交表前 7／3／1 日及當日發電郵；逾期後每日提醒
# 內置版式（src/poster-themes.js RETAIL_THEMES）：活動可直接選用。
BUILTIN = {'value': 'A3 至優價 · 3/3/4', 'a2': 'A2 海報 · 18 件', 'member': 'A3 會員 · 4/4', 'frozen': 'A3 急凍 · 2/4/4', 'wine': 'A3 美酒 · 2/4/4'}
MAX_HEADER = 3 * 1024 * 1024
MAX_TEMPLATE = 40 * 1024 * 1024
TEMPLATE_TYPES = {b'%PDF': 'application/pdf', b'\x89PNG': 'image/png', b'\xff\xd8\xff': 'image/jpeg', b'RIFF': 'image/webp'}


def now():
    return datetime.now(timezone.utc).isoformat()


def add_column(db, table, column, kind):
    """新增欄位；同時開啟的另一連線已加上時不算錯（新安裝第一次載入頁面會同時發出幾個請求）。"""
    try:
        db.execute(f'ALTER TABLE {table} ADD COLUMN {column} {kind}')
    except sqlite3.OperationalError as exc:
        if 'duplicate column' not in str(exc):
            raise


def connect():
    root = Path(os.environ.get('POSTER_DATA_DIR', './data'))
    root.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(root / 'workflow.sqlite3', timeout=30)
    db.row_factory = sqlite3.Row
    db.executescript('''
      CREATE TABLE IF NOT EXISTS material_modules(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, width_mm REAL NOT NULL, height_mm REAL NOT NULL, dpi INTEGER NOT NULL DEFAULT 150,
        rows TEXT NOT NULL, heights TEXT NOT NULL, bg TEXT NOT NULL, panel TEXT, cards INTEGER NOT NULL DEFAULT 0, header TEXT,
        updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activities(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, materials TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
        closed INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_by_name TEXT NOT NULL, created_at TEXT NOT NULL);
    ''')
    # 海報模板：kind='template' 的物料保存原始檔案（PDF 或圖片）及頁碼。
    have_modules = {r['name'] for r in db.execute('PRAGMA table_info(material_modules)')}
    for column, kind in (('kind', 'TEXT'), ('file', 'BLOB'), ('file_name', 'TEXT'), ('file_type', 'TEXT'), ('page', 'INTEGER')):
        if column not in have_modules:
            add_column(db, 'material_modules', column, kind)
    # deadline：採購須提交改價表的日期（日曆「Poster 產品名單交至市場部」）；calendar_key：日曆匯入時用來更新同一活動。
    have = {r['name'] for r in db.execute('PRAGMA table_info(activities)')}
    for column in ('deadline', 'kind', 'calendar_key', 'reminded_on'):
        if column not in have:
            add_column(db, 'activities', column, 'TEXT')
    db.execute('CREATE UNIQUE INDEX IF NOT EXISTS activities_calendar_key ON activities(calendar_key) WHERE calendar_key IS NOT NULL')
    return db


def module_dict(row, with_header=True):
    item = dict(row)
    item.pop('file', None)
    item['kind'] = item.get('kind') or 'layout'
    item['rows'], item['heights'] = json.loads(item['rows']), json.loads(item['heights'])
    item['cards'] = bool(item['cards'])
    if not with_header:
        item['hasHeader'] = bool(item.pop('header'))
    return item


def material_label(db, key):
    if key in BUILTIN:
        return BUILTIN[key]
    row = db.execute('SELECT name FROM material_modules WHERE id=?', (key.removeprefix('module:'),)).fetchone()
    return row['name'] if row else None


def clean_module(body):
    name = str(body.get('name') or '').strip()
    if not 1 <= len(name) <= 60:
        raise HTTPException(422, '物料名稱須為 1–60 字')
    try:
        width, height, dpi = float(body.get('widthMm')), float(body.get('heightMm')), int(body.get('dpi') or 150)
    except (TypeError, ValueError):
        raise HTTPException(422, '請填寫物料闊度及高度（毫米）') from None
    if not (50 <= width <= 3000 and 50 <= height <= 3000) or not 72 <= dpi <= 600:
        raise HTTPException(422, '物料闊度及高度須為 50–3000 毫米，解析度 72–600 DPI')
    px_w, px_h = round(width * dpi / 25.4), round(height * dpi / 25.4)
    # 與編輯器（src/sizing.js）相同：每邊 200–16384 px、總計 1 億像素、寬高比 0.4–2.5。
    if px_w < 200 or px_h < 200:
        raise HTTPException(422, f'此尺寸及解析度只有 {px_w} × {px_h} px，編輯器每邊最少 200 px；請加大尺寸或提高 DPI')
    if px_w > 16384 or px_h > 16384 or px_w * px_h > 100_000_000 or not .4 <= width / height <= 2.5:
        raise HTTPException(422, '此尺寸及解析度超出編輯器上限（每邊 16384 px、1 億像素，寬高比 0.4–2.5）；請降低 DPI')
    rows = body.get('rows')
    if not isinstance(rows, list) or not 1 <= len(rows) <= 5 or any(type(n) is not int or not 1 <= n <= 6 for n in rows):   # True 不算格數
        raise HTTPException(422, '每行商品格數須為 1–5 行，每行 1–6 格')
    heights = body.get('heights') or [1] * len(rows)
    if not isinstance(heights, list) or len(heights) != len(rows) or any(type(v) not in (int, float) or not .2 <= v <= 3 for v in heights):
        raise HTTPException(422, '各行高度比例須與行數相同，每行 0.2–3')
    bg = str(body.get('bg') or '#40c2e8')
    panel = body.get('panel') or None
    if not re.fullmatch(r'#[0-9a-fA-F]{6}', bg) or (panel and not re.fullmatch(r'#[0-9a-fA-F]{6}', str(panel))):
        raise HTTPException(422, '顏色須為 #RRGGBB')
    header = body.get('header')
    if header is not None and header != '' and (not isinstance(header, str) or not re.fullmatch(r'data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+', header)
                                               or len(header) > MAX_HEADER * 4 // 3 + 100):
        raise HTTPException(422, '頂部橫幅／海報框須為 PNG、JPG 或 WebP，最多 3 MB')
    return {'name': name, 'width_mm': width, 'height_mm': height, 'dpi': dpi, 'rows': json.dumps(rows), 'heights': json.dumps(heights),
            'bg': bg, 'panel': panel, 'cards': 1 if body.get('cards') else 0, 'header': header}


def module_columns(db):
    """material_modules 的欄位（不含模板檔案本身，避免列表時讀出大檔案）。"""
    return ', '.join(r['name'] for r in db.execute('PRAGMA table_info(material_modules)') if r['name'] != 'file')


def list_modules():
    db = connect()
    try:
        return {'builtin': [{'id': k, 'name': v} for k, v in BUILTIN.items()],
                'modules': [module_dict(r, False) for r in db.execute(f'SELECT {module_columns(db)} FROM material_modules ORDER BY name')]}
    finally:
        db.close()


def get_module(module_id):
    db = connect()
    try:
        row = db.execute(f'SELECT {module_columns(db)} FROM material_modules WHERE id=?', (module_id,)).fetchone()
    finally:
        db.close()
    if not row:
        raise HTTPException(404, '找不到此物料模組')
    return module_dict(row)


def template_type(data):
    """底圖的實際格式；檔案損壞（例如只有檔頭）時返回 None。"""
    media = next((m for magic, m in TEMPLATE_TYPES.items() if data.startswith(magic) and (m != 'image/webp' or data[8:12] == b'WEBP')), None)
    try:
        if media == 'application/pdf':
            import fitz
            with fitz.open(stream=data, filetype='pdf') as doc:
                if doc.needs_pass or len(doc) < 1:
                    return None
                doc[0].get_pixmap(matrix=fitz.Matrix(.05, .05))   # 第 1 頁可繪製
        elif media:
            from PIL import Image
            with Image.open(io.BytesIO(data)) as image:
                image.load()
                if image.width < 1 or image.height < 1:
                    return None
    except Exception:
        return None
    return media


def pdf_pages(data):
    """PDF 頁數（底圖檔案已通過 template_type 檢查）。"""
    import fitz
    with fitz.open(stream=data, filetype='pdf') as doc:
        return len(doc)


def check_page(page, data, media):
    """頁碼須在檔案範圍內：PDF 按實際頁數，圖片只有第 1 頁。"""
    pages = pdf_pages(data) if media == 'application/pdf' else 1
    if page > pages:
        raise HTTPException(422, f'頁碼超出範圍：此底圖只有 {pages} 頁，請填 1–{pages}')


def save_template(user, module_id, name, page, data, filename):
    """上傳底圖：名稱＋一張海報 PDF／圖片（有商品或空白底）。修改時不上傳檔案＝沿用原檔。"""
    name = str(name or '').strip()
    if not 1 <= len(name) <= 60:
        raise HTTPException(422, '底圖名稱須為 1–60 字')
    if page is not None and not 1 <= page <= 50:
        raise HTTPException(422, '頁碼須為 1–50')
    media = template_type(data) if data else None
    if data and page is None:
        page = 1   # 新檔案沒有指定頁碼：第 1 頁
    if data and not media:
        raise HTTPException(422, '底圖須為完整、可開啟的 PDF、PNG、JPG 或 WebP（檔案可能已損壞）')
    if data:
        check_page(page, data, media)
    db = connect()
    try:
        with db:
            if module_id:
                old = db.execute('SELECT kind FROM material_modules WHERE id=?', (module_id,)).fetchone()
                if not old or old['kind'] != 'template':
                    raise HTTPException(404, '找不到此底圖')
                if not data:   # 沿用原檔：沒有指定頁碼＝沿用原頁碼（只改名稱不可換頁）；有指定時按原檔檢查
                    stored = db.execute('SELECT file, file_type, page FROM material_modules WHERE id=?', (module_id,)).fetchone()
                    page = (stored['page'] or 1) if page is None else page
                    check_page(page, stored['file'] or b'', stored['file_type'])
                db.execute('UPDATE material_modules SET name=?, page=?, updated_by=?, updated_at=? WHERE id=?', (name, page, user['username'], now(), module_id))
                if data:
                    db.execute('UPDATE material_modules SET file=?, file_name=?, file_type=? WHERE id=?', (data, filename[:200], media, module_id))
            else:
                if not data:
                    raise HTTPException(422, '請上傳底圖（PDF 或圖片）')
                module_id = str(uuid.uuid4())
                # 版式欄位對模板沒有意義：填預設值（編輯器不會把模板當恒常版式）。
                db.execute('INSERT INTO material_modules(id,name,width_mm,height_mm,dpi,rows,heights,bg,panel,cards,header,updated_by,updated_at,'
                           'kind,file,file_name,file_type,page) VALUES(?,?,0,0,150,?,?,?,NULL,0,NULL,?,?,?,?,?,?,?)',
                           (module_id, name, '[]', '[]', '#ffffff', user['username'], now(), 'template', data, filename[:200], media, page))
    finally:
        db.close()
    return get_module(module_id)


def template_file(module_id):
    db = connect()
    try:
        row = db.execute("SELECT file, file_name, file_type FROM material_modules WHERE id=? AND kind='template'", (module_id,)).fetchone()
    finally:
        db.close()
    if not row or not row['file']:
        raise HTTPException(404, '找不到此底圖')
    return row


def save_module(user, module_id, body):
    values = clean_module(body)
    db = connect()
    try:
        with db:
            existing = db.execute('SELECT header, kind FROM material_modules WHERE id=?', (module_id,)).fetchone() if module_id else None
            if module_id and not existing:
                raise HTTPException(404, '找不到此物料模組')
            # 上傳的底圖（template）只可經上傳底圖修改：當版式覆寫會清走原檔，任務及下載便讀不到。
            if existing and (existing['kind'] or 'layout') != 'layout':
                raise HTTPException(409, '此物料是上傳的底圖，不能當版式修改；請在「上傳底圖」重新上傳')
            if values['header'] is None and existing:   # 沒有提供＝保留原有橫幅；'' 清除
                values['header'] = existing['header']
            values['header'] = values['header'] or None
            module_id = module_id or str(uuid.uuid4())
            db.execute('INSERT OR REPLACE INTO material_modules(id,name,width_mm,height_mm,dpi,rows,heights,bg,panel,cards,header,updated_by,updated_at) '
                       'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                       (module_id, values['name'], values['width_mm'], values['height_mm'], values['dpi'], values['rows'], values['heights'],
                        values['bg'], values['panel'], values['cards'], values['header'], user['username'], now()))
    finally:
        db.close()
    return get_module(module_id)


def delete_module(module_id):
    db = connect()
    try:
        with db:
            for row in db.execute('SELECT name, materials FROM activities WHERE closed=0'):
                if f'module:{module_id}' in json.loads(row['materials']):
                    raise HTTPException(409, f"海報活動「{row['name']}」仍在使用此物料，請先修改該活動")
            # 任務按物料 id 讀底圖檔案：仍被任務引用時不可刪（已取消的除外；已完成的可「重新開啟」再修改，仍需底圖）。
            has_workflow = 'material' in {r['name'] for r in db.execute('PRAGMA table_info(workflow)')}
            task = has_workflow and db.execute("SELECT code, name FROM workflow WHERE material IN (?, ?) AND status != 'cancelled' LIMIT 1",
                                               (f'module:{module_id}', module_id)).fetchone()
            if task:
                raise HTTPException(409, f"海報任務「{task['code']} {task['name']}」仍在使用此底圖／物料，不能刪除；請先取消該任務或改用其他物料")
            # 待分配（或採購草稿中）的改價表已選用此底圖：確認時才會建立任務，同樣不可刪。
            has_batches = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='price_batches'").fetchone()
            for batch in db.execute("SELECT filename, plan FROM price_batches WHERE status IN ('pending','draft')") if has_batches else []:
                if any(p.get('material') in (f'module:{module_id}', module_id) for p in json.loads(batch['plan']).get('posters', [])):
                    raise HTTPException(409, f"待分配的改價表「{batch['filename']}」已選用此底圖／物料，不能刪除；請先在分配頁改用其他物料或取消該改價表")
            db.execute('DELETE FROM material_modules WHERE id=?', (module_id,))
    finally:
        db.close()
    return {'ok': True}


def valid_day(value):
    """YYYY-MM-DD 且是真實存在的日期（2027-02-31 不接受）。"""
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value or ''):
        return False
    try:
        date.fromisoformat(value)
        return True
    except ValueError:
        return False


def parsed_day(value):
    """資料庫內的日期；舊資料不正確時返回 None，不令整個列表出錯。"""
    try:
        return date.fromisoformat(value) if value else None
    except (TypeError, ValueError):
        return None


def clean_activity(db, body):
    name = str(body.get('name') or '').strip()
    start, end = str(body.get('start') or ''), str(body.get('end') or '')
    if not 1 <= len(name) <= 100:
        raise HTTPException(422, '活動名稱須為 1–100 字')
    if not (valid_day(start) and valid_day(end)) or start > end:
        raise HTTPException(422, '請填寫有效的開始及結束日期（YYYY-MM-DD）')
    materials = body.get('materials')
    if (not isinstance(materials, list) or not 1 <= len(materials) <= 20 or not all(isinstance(k, str) for k in materials)
            or len(set(materials)) != len(materials)):
        raise HTTPException(422, '請選擇此海報活動需要的宣傳物料（最多 20 種）')
    for key in materials:
        if not isinstance(key, str) or not material_label(db, key):
            raise HTTPException(422, '物料不存在，請重新選擇')
    deadline = str(body.get('deadline') or '') or None
    if deadline and not valid_day(deadline):
        raise HTTPException(422, '採購交表日期不正確（YYYY-MM-DD，須為存在的日期）')
    if deadline and deadline > end:
        raise HTTPException(422, f'採購交表日期 {deadline} 晚於推廣結束日期 {end}，交表提醒不會出現；請改正日期')
    return name, start, end, materials, str(body.get('note') or '')[:500], deadline


def submissions(db):
    """{activity id: 已提交的改價表／任務數}（取消的不算）。"""
    counts = {}
    for table in ('workflow', 'price_batches'):
        try:
            rows = db.execute(f"SELECT activity_id, COUNT(*) n FROM {table} WHERE activity_id IS NOT NULL "
                              f"AND status NOT IN ('cancelled','draft') GROUP BY activity_id").fetchall()
        except sqlite3.OperationalError:   # 表格尚未建立
            continue
        for row in rows:
            counts[row['activity_id']] = counts.get(row['activity_id'], 0) + row['n']
    return counts


def list_activities(include_closed=False):
    db = connect()
    try:
        rows = db.execute('SELECT * FROM activities' + ('' if include_closed else ' WHERE closed=0') + ' ORDER BY start DESC, created_at DESC').fetchall()
        result, counts = [], submissions(db)
        for row in rows:
            item = dict(row)
            item['materials'] = [{'id': key, 'name': material_label(db, key) or '（已刪除的物料）'} for key in json.loads(row['materials'])]
            item['closed'] = bool(item['closed'])
            item['submitted'] = counts.get(row['id'], 0)
            start = parsed_day(row['start'])
            lock = start - timedelta(days=LOCK_DAYS_BEFORE) if start else None
            item['lockDate'], item['dueDate'] = (lock.isoformat(), (lock - timedelta(days=DUE_DAYS_BEFORE_LOCK)).isoformat()) if lock else (None, None)
            item.pop('reminded_on', None)
            result.append(item)
        return result
    finally:
        db.close()


def save_activity(user, activity_id, body):
    db = connect()
    try:
        with db:
            name, start, end, materials, note, deadline = clean_activity(db, body)
            if activity_id:
                if not db.execute('UPDATE activities SET name=?,start=?,end=?,materials=?,note=?,closed=?,deadline=? WHERE id=?',
                                  (name, start, end, json.dumps(materials), note, 1 if body.get('closed') else 0, deadline, activity_id)).rowcount:
                    raise HTTPException(404, '找不到此海報活動')
            else:
                activity_id = str(uuid.uuid4())
                db.execute('INSERT INTO activities(id,name,start,end,materials,note,closed,created_by,created_by_name,created_at,deadline) '
                           'VALUES(?,?,?,?,?,?,0,?,?,?,?)',
                           (activity_id, name, start, end, json.dumps(materials), note, user['username'], user['name'], now(), deadline))
    finally:
        db.close()
    return next(a for a in list_activities(True) if a['id'] == activity_id)


def delete_activities(ids):
    """刪除活動；已有改價表或任務的活動改為「已結束」（任務仍保留活動資料），不再出現在選單及提醒。"""
    if not isinstance(ids, list) or not ids or len(ids) > 500 or not all(isinstance(i, str) for i in ids):
        raise HTTPException(422, '請選擇要刪除的海報活動')
    db = connect()
    try:
        with db:
            counts = submissions(db)
            deleted = closed = 0
            for activity_id in dict.fromkeys(ids):
                if counts.get(activity_id):
                    closed += db.execute('UPDATE activities SET closed=1 WHERE id=? AND closed=0', (activity_id,)).rowcount
                else:
                    deleted += db.execute('DELETE FROM activities WHERE id=?', (activity_id,)).rowcount
    finally:
        db.close()
    return {'deleted': deleted, 'closed': closed}


def activity_choice(activity_id, material, allow_closed=False):
    """For a new workflow item: (activity id, material key, label) after checking both exist.
    Without an activity the material may still be chosen (內置版式或物料模組); none at all → automatic.
    allow_closed：提交時已屬此活動、其後活動才結束（例如待分配的改價表），仍可按原活動建立任務。"""
    if not activity_id:
        if not material:
            return None, None, None
        db = connect()
        try:
            label = material_label(db, material)
        finally:
            db.close()
        if not label:
            raise HTTPException(422, '宣傳物料不存在，請重新選擇')
        return None, material, label
    db = connect()
    try:
        row = db.execute('SELECT * FROM activities WHERE id=?' + ('' if allow_closed else ' AND closed=0'), (activity_id,)).fetchone()
        if not row:
            raise HTTPException(422, '海報活動不存在或已結束')
        # 活動的物料只是預設清單：改價表按格數／品類建議的版式（例如 18 格用 A2）或「自動」亦可用。
        if not material:
            return activity_id, None, f"{row['name']} · 自動版式"
        label = material_label(db, material)
        if not label:
            raise HTTPException(422, '宣傳物料不存在，請重新選擇')
        # 上傳底圖是共享模板，舊式自訂版式仍須由活動指定。
        if str(material).startswith('module:') and material not in json.loads(row['materials']):
            shared = db.execute("SELECT 1 FROM material_modules WHERE id=? AND kind='template'", (material[7:],)).fetchone()
            if not shared:
                raise HTTPException(422, f"「{label}」不是海報活動「{row['name']}」的物料，請重新選擇底圖")
        return activity_id, material, f"{row['name']} · {label}"
    finally:
        db.close()


def check_activity_period(activity_id, start, end, what='活動表'):
    """所選海報活動的日期須與活動表／改價表的推廣期重疊：完全不重疊時按活動排出的希望完成及審批截止日期沒有意義。"""
    if not activity_id or not start or not end:
        return
    db = connect()
    try:
        row = db.execute('SELECT name, start, end FROM activities WHERE id=?', (activity_id,)).fetchone()
    finally:
        db.close()
    if row and (str(end) < row['start'] or str(start) > row['end']):
        raise HTTPException(422, f"{what}的推廣期 {start} 至 {end} 與海報活動「{row['name']}」（{row['start']} 至 {row['end']}）完全不重疊，"
                                 '請選擇正確的海報活動，或不屬於任何活動')


LOCK_DAYS_BEFORE = 7     # 審批截止：推廣開始前 7 日（留一星期印刷及派送門店）
DUE_DAYS_BEFORE_LOCK = 3  # 希望完成：審批截止前 3 日（留時間給採購審核）


def activity_dates(activity_id):
    """按活動開始日期定出 (希望完成日期 YYYY-MM-DD, 審批截止 ISO 時間)；沒有活動 → (None, None)。"""
    if not activity_id:
        return None, None
    db = connect()
    try:
        row = db.execute('SELECT start FROM activities WHERE id=?', (activity_id,)).fetchone()
    finally:
        db.close()
    if not row:
        return None, None
    start = parsed_day(row['start'])
    if not start:
        return None, None
    lock = start - timedelta(days=LOCK_DAYS_BEFORE)
    due = lock - timedelta(days=DUE_DAYS_BEFORE_LOCK)
    return due.isoformat(), f'{lock.isoformat()}T23:59:59+08:00'   # 香港時間該日結束時鎖定


def import_calendar(user, data, sheet=None, dry_run=False, today=None):
    """推廣週期日曆 → 活動；以「種類＋開始日期」識別，重新匯入只更新名稱、日期及交表日期，保留市場部改過的物料及結束狀態。"""
    parsed = promo_calendar.parse(data, sheet, today)
    db = connect()
    try:
        with db:
            existing = {r['calendar_key']: r for r in db.execute('SELECT * FROM activities WHERE calendar_key IS NOT NULL')}
            for item in parsed['activities']:
                item['exists'] = item['key'] in existing
            if dry_run:
                return parsed
            for item in parsed['activities']:
                old = existing.get(item['key'])
                if old:
                    db.execute('UPDATE activities SET name=?,start=?,end=?,deadline=?,note=?,kind=?,'
                               'reminded_on=CASE WHEN deadline IS ? THEN reminded_on ELSE NULL END WHERE id=?',
                               (item['name'], item['start'], item['end'], item['deadline'], item['note'], item['kind'], item['deadline'], old['id']))
                else:
                    db.execute('INSERT INTO activities(id,name,start,end,materials,note,closed,created_by,created_by_name,created_at,deadline,kind,calendar_key) '
                               'VALUES(?,?,?,?,?,?,0,?,?,?,?,?,?)',
                               (str(uuid.uuid4()), item['name'], item['start'], item['end'], json.dumps(item['materials']), item['note'],
                                user['username'], user['name'], now(), item['deadline'], item['kind'], item['key']))
    finally:
        db.close()
    created = sum(not a['exists'] for a in parsed['activities'])
    return {**parsed, 'created': created, 'updated': len(parsed['activities']) - created}


def due_activities(today=None, within=DUE_DAYS):
    """尚未有改價表的活動，交表日期在 within 日內或已過（活動未結束）；按交表日期排序。"""
    today = today or date.today()
    horizon = (today + timedelta(days=within)).isoformat()
    result = []
    for item in list_activities():
        deadline = parsed_day(item.get('deadline'))
        if item['submitted'] or not deadline or item['deadline'] > horizon or item['end'] < today.isoformat():
            continue
        item['daysLeft'] = (deadline - today).days
        result.append(item)
    order = {'big': 0, 'fv': 1, 'small': 2}
    return sorted(result, key=lambda a: (a['deadline'], a['start'], order.get(a.get('kind'), 3), a['name']))


BATCH_STATUS = {'pending': '待市場部分配', 'draft': '採購確認分配中', 'confirmed': '已建立海報任務'}


def processing_activities(today=None, keep_days=14):
    """已交改價表或已建立任務的活動（推廣期結束超過 keep_days 日的不列出）：每個活動的改價表及海報任務進度。"""
    try:
        from . import workflow as wf
    except ImportError:
        import workflow as wf
    today = today or date.today()
    since = (today - timedelta(days=keep_days)).isoformat()
    roster = wf.buyer_roster()
    connect().close()   # 新安裝（或新的測試環境）尚未建立活動表：先建立，否則「處理中」清單回 500
    db = wf.connect()
    try:
        activities = [dict(r) for r in db.execute('SELECT * FROM activities WHERE end>=?', (since,))]
        ids = [a['id'] for a in activities]
        if not ids:
            return []
        marks = ','.join('?' * len(ids))
        try:
            batches = [dict(r) for r in db.execute(f"SELECT id,activity_id,filename,status,created_by_name,created_at,updated_at,updated_by_name,tasks "
                                                   f"FROM price_batches WHERE activity_id IN ({marks}) AND status NOT IN ('cancelled','draft') "
                                                   f"ORDER BY created_at", ids)]
        except sqlite3.OperationalError:   # 尚未有改價表
            batches = []
        # 已建立任務而任務已全部刪除（管理員清理）的改價表不再算：否則沒有任務的活動一直留在「處理中」。
        live = {r['campaign_id'] for r in db.execute("SELECT campaign_id FROM workflow WHERE status<>'cancelled'")}
        batches = [{k: v for k, v in b.items() if k != 'tasks'} for b in batches
                   if b['status'] != 'confirmed' or any(t.get('campaign_id') in live for t in json.loads(b['tasks'] or '[]'))]
        tasks = []
        for row in db.execute(f"SELECT * FROM workflow WHERE activity_id IN ({marks}) AND status<>'cancelled' ORDER BY created_at", ids):
            progress = wf.round_progress(db, row, roster=roster) if row['status'] in wf.ROUND_OF else None
            stage = next((st for st in (progress or {}).get('stages', []) if st['key'] == progress['current']), None) if progress else None
            tasks.append({'activity_id': row['activity_id'], 'campaign_id': row['campaign_id'], 'code': row['code'], 'name': row['name'],
                          'status': row['status'], 'statusName': wf.STATUS_NAMES.get(row['status'], row['status']),
                          'round': (progress or {}).get('round'), 'step': stage['name'] if stage else '', 'label': row['activity_label'] or ''})
    finally:
        db.close()
    result = []
    for a in activities:
        mine_batches = [{**b, 'statusName': BATCH_STATUS.get(b['status'], b['status'])} for b in batches if b['activity_id'] == a['id']]
        mine_tasks = [t for t in tasks if t['activity_id'] == a['id']]
        if mine_batches or mine_tasks:
            result.append({'id': a['id'], 'name': a['name'], 'kind': a.get('kind'), 'start': a['start'], 'end': a['end'], 'deadline': a.get('deadline'),
                           'closed': bool(a.get('closed')), 'batches': mine_batches, 'tasks': mine_tasks,
                           # 仍有改價表待市場部分配／採購確認時，之後還會建立任務，不可算「全部可印刷」。
                           'done': bool(mine_tasks) and all(t['status'] == 'approved' for t in mine_tasks)
                                   and all(b['status'] == 'confirmed' for b in mine_batches)})
    return sorted(result, key=lambda a: (a['done'], a['deadline'] or a['start'], a['start'], a['name']))


def remind_activity_deadlines(today=None):
    """交表前 7／3／1 日及當日、逾期後每日，電郵提醒採購提交改價表。
    每個活動每日最多一次；只有寄出成功才記為已提醒，寄失敗的下一次檢查再寄。"""
    today = today or date.today()
    stamp = today.isoformat()
    if not notify.configured():
        return 0
    db = connect()
    try:
        fresh = {r['id'] for r in db.execute('SELECT id FROM activities WHERE reminded_on IS NULL OR reminded_on<>?', (stamp,))}
    finally:
        db.close()
    targets = [a for a in due_activities(today) if (a['daysLeft'] in REMIND_DAYS or a['daysLeft'] < 0) and a['id'] in fresh]
    if not targets:
        return 0
    try:
        from .workflow import people_list
    except ImportError:
        from workflow import people_list
    supervisors = people_list('POSTER_PURCHASE_SUPERVISORS', 'Patrick Chan')   # 管理員設定的名單優先
    to = notify.addresses(supervisors, ('purchaser',))
    base = os.environ.get('POSTER_BASE_URL', '').rstrip('/')
    sent = 0
    for item in targets:
        left = item['daysLeft']
        when = '今日' if left == 0 else f'{left} 日後' if left > 0 else f'已逾期 {-left} 日'
        body = (f"海報活動「{item['name']}」（{item['start']} 至 {item['end']}）的 Poster 產品名單須於 {item['deadline']} 交至市場部（{when}），"
                f"系統仍未收到改價表。\n\n請在海報平台按「上傳改價表」並選擇此海報活動提交。"
                f"\n需要的宣傳物料：{'、'.join(m['name'] for m in item['materials'])}" + (f'\n\n開啟：{base}/#tasks' if base else ''))
        if not notify.deliver_now(to, f"[海報] 待採購提交（{when}）：{item['name']}", body):
            continue
        db = connect()
        try:
            with db:
                db.execute('UPDATE activities SET reminded_on=? WHERE id=?', (stamp, item['id']))
        finally:
            db.close()
        sent += 1
    return sent

async def read_json(request, limit=6 * 1024 * 1024):
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > limit:
            raise HTTPException(413, '資料過大')
        body.extend(chunk)
    try:
        value = json.loads(body or b'{}')
    except ValueError:
        raise HTTPException(422, '資料格式不正確') from None
    if not isinstance(value, dict):
        raise HTTPException(422, '資料格式不正確')
    return value


@router.get('/api/materials')
def materials_index():
    return list_modules()


@router.post('/api/materials/template')
async def material_template(request: Request, name: str = '', page: int | None = None, id: str = '', filename: str = 'template'):
    """上傳底圖（原始檔案作為 body）；id 有值為修改，body 留空沿用原檔。"""
    user = require(request, 'edit', '只有市場部可以上傳底圖')
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_TEMPLATE:
            raise HTTPException(413, '底圖不可超過 40 MB')
        body.extend(chunk)
    return await run_in_threadpool(save_template, user, id or None, name, page, bytes(body), filename)


@router.get('/api/materials/{module_id}/file')
def material_file(module_id: str):
    row = template_file(module_id)
    safe = re.sub(r'[^A-Za-z0-9._-]', '_', row['file_name'] or 'template') or 'template'
    return Response(row['file'], media_type=row['file_type'], headers={'Content-Disposition': f'inline; filename="{safe}"', 'Cache-Control': 'no-store'})


@router.get('/api/materials/{module_id}')
def material_detail(module_id: str):
    return get_module(module_id)


@router.post('/api/materials')
async def material_create(request: Request):
    user = require(request, 'edit', '只有市場部可以設定物料模組')
    return await run_in_threadpool(save_module, user, None, await read_json(request))


@router.put('/api/materials/{module_id}')
async def material_update(module_id: str, request: Request):
    user = require(request, 'edit', '只有市場部可以設定物料模組')
    return await run_in_threadpool(save_module, user, module_id, await read_json(request))


@router.delete('/api/materials/{module_id}')
def material_delete(module_id: str, request: Request):
    require(request, 'edit', '只有市場部可以設定物料模組')
    return delete_module(module_id)


@router.get('/api/activities')
def activities_index(closed: bool = False):
    return list_activities(closed)


@router.post('/api/activities')
async def activity_create(request: Request):
    user = require(request, 'edit', '只有市場部可以創建海報活動')
    return await run_in_threadpool(save_activity, user, None, await read_json(request, 64 * 1024))


@router.put('/api/activities/{activity_id}')
async def activity_update(activity_id: str, request: Request):
    user = require(request, 'edit', '只有市場部可以修改海報活動')
    return await run_in_threadpool(save_activity, user, activity_id, await read_json(request, 64 * 1024))


@router.get('/api/activities/due')
def activities_due():
    return due_activities()


@router.get('/api/activities/processing')
def activities_processing():
    return processing_activities()


@router.post('/api/activities/calendar')
async def activity_calendar(request: Request, sheet: str = '', dry_run: bool = False):
    """市場部或採購上傳推廣週期日曆（.xlsx）：dry_run 先預覽，確認後建立／更新活動。"""
    user = request.state.user
    if not {'edit', 'submit'} & set(user['permissions']):
        raise HTTPException(403, '只有市場部或採購可以匯入推廣週期日曆')
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_CALENDAR:
            raise HTTPException(413, '日曆檔案不可超過 10 MB')
        body.extend(chunk)
    if not body:
        raise HTTPException(422, '請上傳推廣週期日曆')
    return await run_in_threadpool(import_calendar, user, bytes(body), sheet or None, dry_run)


@router.post('/api/activities/delete')
async def activity_delete(request: Request):
    """市場部或採購刪除活動（例如匯入日曆後不需要的活動）。"""
    user = request.state.user
    if not {'edit', 'submit'} & set(user['permissions']):
        raise HTTPException(403, '只有市場部或採購可以刪除海報活動')
    body = await read_json(request, 64 * 1024)
    return await run_in_threadpool(delete_activities, body.get('ids'))
