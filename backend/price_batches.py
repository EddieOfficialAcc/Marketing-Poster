"""採購上傳的改價表 → 市場部選擇商品及海報 → 建立海報任務。

需求：「表格導入後由 MKT 選擇相應產品和相應 Poster」。採購上傳改價表後不直接建立任務，而是存成一份
「待分配」的改價表：系統按推廣類別建議分組，市場部可把商品（每一格）移到其他海報、新增或改名海報、
選每張海報的宣傳物料、設為不上海報；確認後才按分配建立海報任務（每張海報一個任務）。
"""
import json
import logging
import re
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool

try:
    from .auth import require
    from .price_sheet import parse_price_sheet, poster_records, poster_csv, MAX_SLOTS, hero_rows
    from . import vision_llm
    from .materials import activity_choice, check_activity_period
    from . import notify
except ImportError:
    from auth import require
    from price_sheet import parse_price_sheet, poster_records, poster_csv, MAX_SLOTS, hero_rows
    import vision_llm
    from materials import activity_choice, check_activity_period
    import notify

router = APIRouter(prefix='/api/price-batches')
logger = logging.getLogger(__name__)


def suggest_names(slots):
    """AI 為多款同一格的商品起一個整體名稱（例如 9 款 Nespresso 咖啡膠囊 → 星巴克Nespresso咖啡膠囊）；
    未設定 AI 或失敗時保留系統按共同字眼起的名稱。返回 {key: name}。"""
    groups = {k: s for k, s in slots.items() if len(s.get('items', [])) > 1}
    if not groups or not vision_llm.configured():
        return {}
    lines = [{'key': k, 'brand': s['items'][0].get('brand', ''), 'names': [i['name'] for i in s['items']]} for k, s in groups.items()]
    prompt = ('以下每組是超市海報同一格的多款商品（同一優惠）。請為每組起一個放在海報上的整體商品名稱：'
              '繁體中文、保留品牌（品牌放最前，例如「星巴克Nespresso咖啡膠囊」）、不含容量規格及口味、不超過 20 字。'
              '只回覆 JSON：{"names":[{"key":"…","name":"…"}]}。\n' + json.dumps(lines, ensure_ascii=False))
    try:
        answer = vision_llm.ask_json(prompt, [])
        return {str(n['key']): str(n['name']).strip()[:40] for n in answer.get('names', []) if str(n.get('key')) in groups and str(n.get('name') or '').strip()}
    except Exception as exc:   # AI 只是建議，失敗不影響上傳
        logger.warning('price sheet name suggestion failed: %s', exc)
        return {}


def wf():
    try:
        from . import workflow
    except ImportError:
        import workflow
    return workflow


def connect():
    db = wf().connect()
    db.executescript('''
      CREATE TABLE IF NOT EXISTS price_batches(
        id TEXT PRIMARY KEY, filename TEXT NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_by_name TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by_name TEXT, activity_id TEXT, activity_label TEXT,
        options TEXT NOT NULL, slots TEXT NOT NULL, plan TEXT NOT NULL, skipped TEXT NOT NULL, tasks TEXT NOT NULL DEFAULT '[]');
    ''')
    columns = {r[1] for r in db.execute('PRAGMA table_info(price_batches)')}
    for column, kind in (('cycle', "TEXT NOT NULL DEFAULT ''"), ('submit_key', 'TEXT')):
        if column not in columns:
            try:
                db.execute(f'ALTER TABLE price_batches ADD COLUMN {column} {kind}')
            except sqlite3.OperationalError as exc:   # another connection added it first
                if 'duplicate column' not in str(exc):
                    raise
    return db


def earlier_upload(db, user, submit_key):
    """同一帳號以同一提交識別（Idempotency-Key）已上傳的改價表：回應遺失後重試時沿用，不再多建一個待分配批次。"""
    if not submit_key:
        return None
    row = db.execute("SELECT id, slots, plan FROM price_batches WHERE created_by=? AND submit_key=? AND status<>'draft' ORDER BY created_at LIMIT 1",
                     (user['username'], submit_key)).fetchone()
    return row and {'batch': row['id'], 'posters': len(json.loads(row['plan']).get('posters', [])), 'slots': len(json.loads(row['slots'])),
                    'existing': True}


def create_batch(user, data, filename, options, activity=None, material=None, status='pending', parsed=None, submit_key=None):
    """改價表：按推廣類別自動切分成多個活動（海報）。採購在「檢查」時得到草稿（draft），確認商品名稱及 Hero 後直接建立任務；
    經 API 直接上傳的改價表則存成待分配（pending）。"""
    if status != 'draft':
        db = connect()
        try:
            earlier = earlier_upload(db, user, submit_key)
        finally:
            db.close()
        if earlier:
            return earlier
    parsed = parsed or parse_price_sheet(data, filename)
    if parsed['errors']:
        more = f"（另有 {len(parsed['errors']) - 5} 項）" if len(parsed['errors']) > 5 else ''
        raise HTTPException(422, '改價表有錯誤，請先按「檢查 Excel」修正：' + '；'.join(f"第 {e['row']} 行 {e['message']}" for e in parsed['errors'][:5]) + more)
    activity, material, label = activity_choice(activity, material)
    slots, posters = {}, []
    for index, poster in enumerate(parsed['posters'], 1):
        for slot in poster['slots']:
            slots[slot['key']] = slot
        # 底圖版式按活動自動選（酒→美酒、Frozen→優鮮食材、會員→會員賞、其他→A3／A2 至優價）
        posters.append({'id': f'p{index}', 'name': poster['name'][:100], 'material': material or poster['material'], 'slots': [s['key'] for s in poster['slots']]})
    for key, name in suggest_names(slots).items():
        # 海報上品牌另印一行：AI 名稱以品牌開頭時拆回品牌欄，避免「家樂氏／家樂氏玉米片」重複
        brand = slots[key]['record'].get('brand') or ''
        if brand and name.startswith(brand) and len(name) > len(brand):
            name = name[len(brand):].strip()
        slots[key]['sheetName'] = slots[key]['record']['name']   # 改價表本身生成的名稱：更換改價表時判斷名稱有沒有在表上改過
        slots[key]['record']['name'] = name
        slots[key]['aiName'] = True
    first = next(iter(slots.values()))
    cycle = ' '.join(filter(None, [parsed.get('cycle', ''), f"{first['start']} 至 {first['end']}"]))
    batch_id, stamp = str(uuid.uuid4()), wf().now()
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            # 兩個相同請求同時送出：後到的在鎖內看到先寫入的批次並沿用。
            earlier = status != 'draft' and earlier_upload(db, user, submit_key)
            if earlier:
                return earlier
            # 只做了檢查、沒有提交的草稿保留兩天
            db.execute("DELETE FROM price_batches WHERE status='draft' AND created_at<?", ((datetime.now(timezone.utc) - timedelta(days=2)).isoformat(),))
            db.execute('INSERT INTO price_batches(id,filename,status,created_by,created_by_name,created_at,updated_at,activity_id,activity_label,'
                       'options,slots,plan,skipped,cycle,submit_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                       (batch_id, filename[:200], status, user['username'], user['name'], stamp, stamp, activity, label,
                        json.dumps(options, ensure_ascii=False), json.dumps(slots, ensure_ascii=False),
                        json.dumps({'posters': posters, 'excluded': [], 'overrides': {}}, ensure_ascii=False),
                        json.dumps(parsed['skipped'], ensure_ascii=False), cycle, submit_key if status != 'draft' else None))
    finally:
        db.close()
    if status == 'draft':
        return get_batch(user, batch_id)
    try:
        if notify.configured():
            body = f"{user['name']} 上傳了改價表「{filename}」（{len(slots)} 格商品，建議 {len(posters)} 張海報），請在任務列表「待分配改價表」選擇商品及海報。"
            notify.send(notify.addresses((), ('marketing',)), f'[海報] 新改價表待分配：{filename}', body)
    except Exception:
        pass
    return {'batch': batch_id, 'posters': len(posters), 'slots': len(slots)}


def row_dict(row, full=False):
    item = {k: row[k] for k in ('id', 'filename', 'status', 'created_by', 'created_by_name', 'created_at', 'updated_at', 'updated_by_name',
                                'activity_id', 'activity_label', 'cycle')}
    plan, slots = json.loads(row['plan']), json.loads(row['slots'])
    item['tasks'] = json.loads(row['tasks'])
    item['posterCount'] = len([p for p in plan['posters'] if p['slots']])
    item['slotCount'] = len(slots)
    if full:
        item.update(plan=plan, slots=slots, skipped=json.loads(row['skipped']), options=json.loads(row['options']))
    return item


def get_row(db, batch_id):
    row = db.execute('SELECT * FROM price_batches WHERE id=?', (batch_id,)).fetchone()
    if not row:
        raise HTTPException(404, '找不到此改價表')
    return row


def visible(user, row):
    p = set(user['permissions'])
    return bool({'edit', 'admin'} & p) or row['created_by'] == user['username'] or 'submit' in p


def list_batches(user, status=''):
    db = connect()
    try:
        # 待處理（待分配、草稿）的改價表全部列出，不可因數量多而讓較早提交的從列表消失；已完成／已取消的只列最近 100 份。
        open_rows = db.execute("SELECT * FROM price_batches WHERE status IN ('pending','draft') AND (?='' AND status='pending' OR status=?) "
                               'ORDER BY created_at DESC', (status, status)).fetchall()
        done_rows = [] if status in ('pending', 'draft') else db.execute(
            "SELECT * FROM price_batches WHERE status NOT IN ('pending','draft') AND (?='' OR status=?) ORDER BY created_at DESC LIMIT 100",
            (status, status)).fetchall()
        rows = sorted([*open_rows, *done_rows], key=lambda r: r['created_at'], reverse=True)
    finally:
        db.close()
    return [row_dict(r) for r in rows if visible(user, r)]


def get_batch(user, batch_id):
    db = connect()
    try:
        row = get_row(db, batch_id)
    finally:
        db.close()
    if not visible(user, row):
        raise HTTPException(403, '沒有權限')
    return row_dict(row, True)


MAX_POSTERS = 60


def clean_plan(plan, slots):
    """Each slot in at most one poster or in 不上海報; names and materials checked; empty posters dropped."""
    if not isinstance(plan, dict) or not isinstance(plan.get('posters'), list) or not isinstance(plan.get('excluded', []), list):
        raise HTTPException(422, '分配資料格式不正確')
    # 超出上限時報錯，不可靜默截斷（被截掉的海報商品會被當作「不上海報」）。
    if len(plan['posters']) > 300 or sum(1 for p in plan['posters'] if isinstance(p, dict) and p.get('slots')) > MAX_POSTERS:
        raise HTTPException(422, f'一份改價表最多分配 {MAX_POSTERS} 張海報，請合併部分海報或分開上傳')
    seen, posters = set(), []
    for poster in plan['posters']:
        if not isinstance(poster, dict) or not isinstance(poster.get('slots'), list):
            raise HTTPException(422, '分配資料格式不正確')
        name = str(poster.get('name') or '').strip()[:100]
        keys = [str(k) for k in poster['slots']]
        if len(set(keys)) != len(keys) or any(k not in slots or k in seen for k in keys):   # 同一張海報內重複亦拒絕
            raise HTTPException(422, '商品分配重複或不存在，請重新開啟分配頁')
        seen.update(keys)
        if keys and not name:
            raise HTTPException(422, '請為每張海報填寫名稱')
        posters.append({'id': str(poster.get('id') or uuid.uuid4().hex[:8])[:20], 'name': name, 'material': str(poster.get('material') or '')[:60], 'slots': keys})
    excluded = [str(k) for k in plan.get('excluded', []) if str(k) in slots and str(k) not in seen]
    missing = set(slots) - seen - set(excluded)
    # 採購確認時的修改：商品名稱、品牌、Hero（每格）
    overrides = {}
    for key, change in (plan.get('overrides') or {}).items() if isinstance(plan.get('overrides'), dict) else []:
        if str(key) not in slots or not isinstance(change, dict):
            continue
        clean = {}
        for field in ('name', 'brand'):
            if isinstance(change.get(field), str):
                clean[field] = change[field].strip()
        problem = ('name' in clean and not clean['name'] and f"第 {slots[str(key)]['row']} 行的商品名稱不可空白"
                   # 與活動表文字欄上限相同：不可截斷（末尾常是型號或規格）
                   or len(clean.get('name', '')) > 100 and f"第 {slots[str(key)]['row']} 行的商品名稱最多 100 字（目前 {len(clean['name'])} 字）"
                   # 與編輯器及備份讀取相同上限
                   or len(clean.get('brand', '')) > 60 and f"第 {slots[str(key)]['row']} 行的品牌最多 60 字")
        if problem and str(key) in seen:
            raise HTTPException(422, problem)
        if problem:   # 已移到「不上海報」：不會建立任務，不擋確認（與頁面的檢查相同）；無效的名稱／品牌不保留，其餘修改保留
            clean = {k: v for k, v in clean.items() if k == 'brand' and len(v) <= 60 or k == 'name' and 0 < len(v) <= 100}
        if isinstance(change.get('hero'), bool):
            clean['hero'] = change['hero']
        if clean:
            overrides[str(key)] = clean
    return {'posters': posters, 'excluded': excluded + sorted(missing, key=lambda k: slots[k]['row']), 'overrides': overrides}


def applied(slot, override):
    """A slot with 採購's corrections (name, brand, Hero) applied."""
    record = {**slot['record'], **{k: v for k, v in override.items() if k in ('name', 'brand')}}
    return {**slot, 'record': record, 'hero': override.get('hero', slot['hero'])}


def confirmed_poster(db, campaign_id):
    """此任務由改價表批次建立時：該張海報的各格（原本生成的格及採購確認時的修改，按分配次序）及物料；否則 None。"""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='price_batches'").fetchone():
        return None
    # 任務記下了建立它的改價表（batch_id）；升級前未補上的才按改價表的任務清單搜尋。
    link = db.execute('SELECT batch_id FROM workflow WHERE campaign_id=?', (campaign_id,)).fetchone()
    rows = (db.execute("SELECT slots,plan,tasks FROM price_batches WHERE status='confirmed' AND id=?", (link['batch_id'],)) if link and link['batch_id']
            else db.execute("SELECT slots,plan,tasks FROM price_batches WHERE status='confirmed' AND tasks LIKE ?", (f'%{campaign_id}%',)))
    for row in rows:
        index = next((i for i, t in enumerate(json.loads(row['tasks'])) if t.get('campaign_id') == campaign_id), None)
        posters = [p for p in json.loads(row['plan'])['posters'] if p['slots']]   # 與 confirm 相同：任務按非空海報的次序建立
        if index is None or index >= len(posters):
            continue
        plan, slots = json.loads(row['plan']), json.loads(row['slots'])
        return {'slots': [(slots[k], (plan.get('overrides') or {}).get(k, {})) for k in posters[index]['slots'] if k in slots],
                'material': posters[index]['material'],
                # 整份改價表的格及哪些屬於此任務：換表時同一貨號分到幾張海報，按此分辨哪一格是此任務的
                'every': list(slots.values()), 'mine': set(posters[index]['slots'])}
    return None


def own_slots(db, campaign_id, candidates, every):
    """更換改價表：candidates＝新表中與此任務有相同貨號的格，every＝新表全部的格。同一貨號在舊表分到幾張海報
    （例如 P1 兩行，$10 給本張、$12 給另一張）時，按該貨號在表上出現的次序對應（新表第 n 次出現＝舊表第 n 次出現），
    只取對應到此任務的格，不可把另一張海報的同貨號商品串進來。不是由改價表批次建立的任務原樣返回。"""
    found = confirmed_poster(db, campaign_id)
    if not found:
        return candidates
    codes = lambda s: ({i['code'] for i in s.get('items') or []} | {s['record'].get('code')}) - {None, ''}
    by_row = lambda pool, code: sorted((s for s in pool if code in codes(s)), key=lambda s: s['row'])
    kept = []
    for slot in candidates:
        for code in codes(slot):
            old, new = by_row(found['every'], code), by_row(every, code)
            if not old:
                continue
            index = next(i for i, s in enumerate(new) if s is slot)
            # 新表多了此貨號的行（舊表沒有對應）：舊表此貨號全部屬於此任務時才算此任務的
            mine = str(old[index]['key']) in found['mine'] if index < len(old) else all(str(s['key']) in found['mine'] for s in old)
            if mine:
                kept.append(slot)
                break
    return kept


def carry_edits(db, campaign_id, slots):
    """更換改價表：沿用採購確認時的修改（商品名稱、品牌、Hero）、分配次序及 Hero 版式分行。
    每一欄以舊改價表原本生成的值為基準：新表該欄與基準相同（表上沒改）→ 沿用確認時的修改；新表改了 → 以新表為準。
    返回 (各格, 每行商品數或 None)；不是由改價表批次建立的任務原樣返回。"""
    found = confirmed_poster(db, campaign_id)
    if not found:
        return slots, None
    codes = lambda s: {i['code'] for i in s.get('items') or []} | {s['record'].get('code')}
    placed = []
    for slot in slots:
        position, match = next(((i, pair) for i, pair in enumerate(found['slots']) if codes(pair[0]) & codes(slot)), (len(found['slots']), None))
        if match:
            old, override = match
            confirmed = applied(old, override)
            # AI 起的名稱也算確認時的修改；舊批次沒有記下改價表名稱時，當作表上沒改（保留 AI 名稱）。
            base = {'name': old.get('sheetName') or (slot['record'].get('name') if old.get('aiName') else old['record'].get('name')),
                    'brand': old['record'].get('brand')}
            record = dict(slot['record'])
            for field in ('name', 'brand'):
                if confirmed['record'].get(field) != base[field] and record.get(field) == base[field]:
                    record[field] = confirmed['record'][field]
            hero = confirmed['hero'] if confirmed['hero'] != old['hero'] and slot['hero'] == old['hero'] else slot['hero']
            slot = {**slot, 'record': record, 'hero': hero}
        placed.append((position, slot))
    # 按確認時的分配次序（新增的格排最後）；poster_records 再把 Hero 排最前。
    result = [s for _, s in sorted(placed, key=lambda pair: pair[0])]
    return result, hero_rows(found['material'] or 'value', len(result), sum(1 for s in result if s['hero']))


def stale_plan(current, base):
    """base：頁面開啟／上次保存時分配的 updated_at；之後有人保存過（不同）即過期。"""
    return isinstance(base, str) and bool(base) and current['updated_at'] != base


STALE_PLAN = '分配已被其他人修改並保存，你畫面上的是舊方案：請重新開啟分配頁，按最新方案確認'


def save_plan(user, batch_id, plan, base=None):
    db = connect()
    try:
        with db:
            # 鎖定後才讀狀態，並只更新仍待分配的批次：同時「確認」時不會改動已建立任務的分配記錄。
            db.execute('BEGIN IMMEDIATE')
            row = get_row(db, batch_id)
            if row['status'] not in ('pending', 'draft'):
                raise HTTPException(409, '此改價表已建立任務或已取消')
            if stale_plan(row, base):
                raise HTTPException(409, STALE_PLAN)
            plan = clean_plan(plan, json.loads(row['slots']))
            if not db.execute("UPDATE price_batches SET plan=?,updated_at=?,updated_by_name=? WHERE id=? AND status IN ('pending','draft')",
                              (json.dumps(plan, ensure_ascii=False), wf().now(), user['name'], batch_id)).rowcount:
                raise HTTPException(409, '此改價表已建立任務或已取消')
    finally:
        db.close()
    return get_batch(user, batch_id)


def may_confirm(user, row):
    """上傳改價表的採購確認自己的改價表；市場部亦可。"""
    return row['created_by'] == user['username'] or bool({'edit', 'admin'} & set(user['permissions']))


def already_confirmed(user, row, plan, slots):
    """已按同一方案確認過（例如回應遺失後重試）：返回當時建立的任務，不報錯亦不重複建單；方案不同或已取消時 None。"""
    if row['status'] != 'confirmed':
        return None
    try:
        if plan is not None and clean_plan(plan, slots) != json.loads(row['plan']):
            return None
    except HTTPException:
        return None
    return {**row_dict(row, True), 'created': json.loads(row['tasks']), 'existing': True}


def confirm(user, batch_id, plan=None, options=None, activity=None, base=None):
    """Create one workflow task per poster in the plan (all or nothing)."""
    w = wf()
    db = connect()
    try:
        row = get_row(db, batch_id)
    finally:
        db.close()
    if not may_confirm(user, row):
        raise HTTPException(403, '只有上傳此改價表的採購或市場部可以確認')
    slots = json.loads(row['slots'])
    if row['status'] not in ('pending', 'draft'):
        repeated = already_confirmed(user, row, plan, slots)
        if repeated:
            return repeated
        raise HTTPException(409, '此改價表已建立任務或已取消')
    plan_from_saved = plan is None
    plan = clean_plan(plan if plan is not None else json.loads(row['plan']), slots)
    options = {**json.loads(row['options']), **(options or {})}
    activity_id = row['activity_id'] if activity is None else (activity or None)
    if activity_id:   # 希望完成及審批截止日期跟活動日期
        options['due'], options['lock_at'] = w.activity_dates(activity_id)
    # 與上傳時相同：希望完成日期須為真實日期（YYYY-MM-DD），審批截止須為有效時間，否則不建立任何任務。
    if options.get('due'):
        try:
            datetime.strptime(str(options['due']), '%Y-%m-%d')
        except ValueError:
            raise HTTPException(422, '希望完成日期格式不正確（YYYY-MM-DD）') from None
    w.parse_moment(options.get('lock_at'))
    posters = [p for p in plan['posters'] if p['slots']]
    if not posters:
        raise HTTPException(422, '請最少把一件商品放到海報')
    names = [p['name'] for p in posters]
    if len(set(names)) != len(names):
        raise HTTPException(422, '海報名稱重複，請改用不同名稱')
    parts = []
    for poster in posters:
        chosen = [applied(slots[k], plan['overrides'].get(k, {})) for k in poster['slots']]
        records = poster_records(chosen, poster['name'])
        layout = hero_rows(poster['material'] or 'value', len(chosen), sum(1 for s in chosen if s['hero']))
        if layout:
            records[0]['layoutRows'] = layout        # Hero 格放大在第一行
        sheet = poster_csv(records)
        name = f"{row['filename'].rsplit('.', 1)[0][:80]} · {poster['name']}.csv"[:200]
        kind, info = w.parse_sheet(sheet, name)
        check_activity_period(activity_id, info.get('start'), info.get('end'), f"「{poster['name']}」")
        # 提交時已屬此活動而其後活動被結束：仍按原活動建立任務（分配頁沒有改選活動的入口，不可卡住整份改價表）。
        activity, material, label = activity_choice(activity_id, poster['material'] or None, allow_closed=activity_id == row['activity_id']) \
            if (activity_id or poster['material']) else (None, None, None)
        if not activity_id and row['cycle']:
            label = f"{row['cycle']}"            # 同一張改價表＝同一週期的多個活動
        notices = [n for k in poster['slots'] for n in slots[k]['notices']]
        info['reminders'] = '；'.join(filter(None, ['、'.join(notices), info.get('reminders')]))[:1500]
        parts.append((kind, sheet, name, info, activity, material, label))
    approver, approver_name = w.final_approver_choice(options.get('final_approver'))
    lock = w.parse_moment(options.get('lock_at'))
    batch_label = row['activity_label'] if activity_id == row['activity_id'] else activity_choice(activity_id, None)[2] if activity_id else None
    note = '；'.join(filter(None, [options.get('note') or '', f"改價表「{row['filename']}」由 {user['name']} 分配"]))[:500]
    created = []
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            current = get_row(db, batch_id)
            if current['status'] not in ('pending', 'draft'):
                repeated = already_confirmed(user, current, plan if not plan_from_saved else None, slots)
                if repeated:
                    return repeated
                raise HTTPException(409, '此改價表已建立任務或已取消')
            # 確認前分配有另一次保存（市場部同時修改）：以鎖定時的最新分配為準，請重新確認。
            if plan_from_saved and current['plan'] != row['plan']:
                raise HTTPException(409, '分配剛被修改，請重新開啟分配頁確認後再提交')
            # 頁面送來的分配：以開啟時的版本（base）核對，期間有人保存過即拒絕，不可用舊方案覆蓋已保存的分配。
            # 沒有 base 的請求只可確認與已保存相同的分配。
            if not plan_from_saved and (stale_plan(current, base) or not base and plan != clean_plan(json.loads(current['plan']), slots)):
                raise HTTPException(409, STALE_PLAN)
            owner = {'username': row['created_by'], 'name': row['created_by_name']}   # 任務的提交人仍是上傳改價表的採購
            for kind, sheet, name, info, activity, material, label in parts:
                created.append(w.insert_item(db, owner, kind, sheet, name, info, options.get('priority') or 'normal', options.get('due') or None,
                                             note, approver, approver_name, lock, activity, material, label, batch_id=batch_id))
            # 確認時選的活動亦記在改價表上：活動進度可追溯本次提交（與建立的任務一致）。
            db.execute('UPDATE price_batches SET status=?,plan=?,tasks=?,updated_at=?,updated_by_name=?,activity_id=?,activity_label=? WHERE id=?',
                       ('confirmed', json.dumps(plan, ensure_ascii=False), json.dumps(created, ensure_ascii=False), w.now(), user['name'],
                        activity_id, batch_label, batch_id))
    finally:
        db.close()
    for item in created:
        w.announce(item['campaign_id'], 'submitted', note)
    return {**get_batch(user, batch_id), 'created': created}


def cancel(user, batch_id):
    db = connect()
    try:
        with db:
            # 與「確認」互斥：鎖定後才讀狀態，只取消仍待分配的批次（已建立任務的不可變成已取消）。
            db.execute('BEGIN IMMEDIATE')
            row = get_row(db, batch_id)
            if row['status'] != 'pending':
                raise HTTPException(409, '此改價表已建立任務或已取消')
            if row['created_by'] != user['username'] and not {'edit', 'admin'} & set(user['permissions']):
                raise HTTPException(403, '只有上傳人或市場部可以取消')
            if not db.execute("UPDATE price_batches SET status=?,updated_at=?,updated_by_name=? WHERE id=? AND status='pending'",
                              ('cancelled', wf().now(), user['name'], batch_id)).rowcount:
                raise HTTPException(409, '此改價表已建立任務或已取消')
    finally:
        db.close()
    return get_batch(user, batch_id)


async def body_json(request, limit=512 * 1024):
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


@router.get('')
def batches(request: Request, status: str = ''):
    return list_batches(request.state.user, status if status in ('pending', 'draft', 'confirmed', 'cancelled') else '')


@router.get('/{batch_id}')
def batch(batch_id: str, request: Request):
    return get_batch(request.state.user, batch_id)


@router.put('/{batch_id}/plan')
async def batch_plan(batch_id: str, request: Request):
    user = require(request, 'edit', '只有市場部可以分配商品到海報')
    body = await body_json(request)
    return await run_in_threadpool(save_plan, user, batch_id, body.get('plan'), body.get('base'))


OPTION_KEYS = ('priority', 'due', 'note', 'final_approver', 'lock_at')


@router.post('/{batch_id}/confirm')
async def batch_confirm(batch_id: str, request: Request):
    user = request.state.user
    if not {'submit', 'edit', 'admin'} & set(user['permissions']):
        raise HTTPException(403, '沒有權限')
    body = await body_json(request)
    options = body.get('options') if isinstance(body.get('options'), dict) else {}
    options = {k: str(options[k])[:500] for k in OPTION_KEYS if options.get(k)}
    if options.get('priority') and options['priority'] not in ('high', 'normal', 'low'):
        raise HTTPException(422, '重要性不正確')
    activity = body.get('activity') if isinstance(body.get('activity'), str) else None
    return await run_in_threadpool(confirm, user, batch_id, body.get('plan'), options, activity, body.get('base'))


@router.post('/{batch_id}/cancel')
def batch_cancel(batch_id: str, request: Request):
    return cancel(request.state.user, batch_id)
