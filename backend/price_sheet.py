"""採購部原本的改價表（.xlsb／.xlsx，工作表「推廣貨品詳情」）→ 每張海報一份標準活動表。

改價表的規則（Cycle 20、21 實測）：
- 第 3、4 行是兩層表頭；欄位按表頭名稱尋找（不同期數的欄位位置會移動）。
- 有「推廣類別」及「序號」的行才上海報；同一推廣類別是一張海報，序號相同的行放在同一格（多款口味）。
  只有改價、沒有類別或序號的行不上海報。
- 推廣類別接續上一類別的序號（例如 會員積分+200分 1–2、+300分 3、+400分 4；麵 11–12 接 Frozen 1–10）＝同一張海報。
- 「不出海報」（備註或各款欄）不上海報；「Hero／H」的格排最前；NEW／new 或「新產品」Y 加「新」角標。
- 價錢用「短期推廣」的 HK 價錢及件數（優惠總價）；原價用 P1；日期用短期推廣的開始及結束日期；原產地→產地國旗。
"""
import csv
import io
import os
import re
import zipfile
from collections import OrderedDict
from datetime import date, datetime, timedelta

from fastapi import HTTPException

SHEET = '推廣貨品詳情'
STORES = '全港分店'
EXCEL_EPOCH = date(1899, 12, 30)
HERO = {'hero', 'h'}
NEW = {'new', 'NEW', 'New'}
SPEC = re.compile(r'\s+((?:\d+(?:\.\d+)?\s?(?:ml|mL|ML|l|L|g|G|kg|KG|Kg|oz|OZ|s|S|pc|pcs|PC|包|支|件|片|入|克|公克|毫升|公斤|公升|升)(?:\s?[x\*×]\s?\d+\s?(?:s|S|ml|g|L)?)?)|T\d+(?:x\d+)?)\s*$')
# 容量緊貼名稱（例如「苹果汁250ml」、「米500克」）：只認容量／重量單位，避免把型號當成規格。
SPEC_TIGHT = re.compile(r'(?<=[^\d\s.x×*])(\d+(?:\.\d+)?\s?(?:ml|mL|ML|l|L|g|G|kg|KG|Kg|oz|OZ|包|支|件|片|入|克|公克|毫升|公斤|公升|升)(?:\s?[x\*×]\s?\d+\s?(?:ml|g|L)?)?)\s*$')


def text(value):
    if value is None:
        return ''
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def is_price_sheet(data, filename=''):
    """.xlsb, or an .xlsx containing the 推廣貨品詳情 sheet."""
    name = (filename or '').lower()
    if name.endswith('.xlsb'):
        return True
    if not name.endswith('.xlsx'):
        return False
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            return SHEET.encode() in archive.read('xl/workbook.xml')
    except (zipfile.BadZipFile, KeyError):
        return False


def read_rows(data, filename='', name=SHEET, required=True):
    try:
        if (filename or '').lower().endswith('.xlsb'):
            from pyxlsb import open_workbook
            with open_workbook(io.BytesIO(data)) as workbook:
                if name not in workbook.sheets:
                    if not required:
                        return []
                    raise HTTPException(422, f'改價表沒有「{name}」工作表')
                with workbook.get_sheet(name) as sheet:
                    return [[cell.v for cell in row] for row in sheet.rows()]
        from openpyxl import load_workbook
        workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        try:
            if name not in workbook.sheetnames and not required:
                return []
            sheet = workbook[name]
            # 匯出程式可能記錄了錯誤（偏小）的資料範圍：不採用快取範圍，按實際內容讀到最後一行（與活動表相同）。
            sheet.reset_dimensions()
            return [list(row) for row in sheet.iter_rows(values_only=True)]
        finally:
            workbook.close()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(422, '改價表讀取失敗，請確認檔案完整且未加密') from exc


def day(value):
    if isinstance(value, (int, float)) and 30000 < value < 80000:
        return (EXCEL_EPOCH + timedelta(days=int(value))).isoformat()
    if isinstance(value, (date, datetime)):
        return value.strftime('%Y-%m-%d')
    value = text(value)
    for pattern in ('%Y-%m-%d', '%d/%m/%Y'):
        try:
            return datetime.strptime(value, pattern).strftime('%Y-%m-%d')
        except ValueError:
            pass
    return ''


def money(value):
    if isinstance(value, (int, float)) and value > 0:
        # 不四捨五入：12.345 保留原值，與文字格式相同交由檢查報錯（只去掉 Excel 浮點誤差）。
        return f'{round(value, 6):.6f}'.rstrip('0').rstrip('.')
    # 只容許開頭一個 $（例如 $12）；「1$2」之類不可去掉 $ 後當成 12，交由檢查報錯。
    value = re.sub(r'^\$\s*', '', text(value))
    return value if re.fullmatch(r'\d+(\.\d+)?', value) and float(value) > 0 else ''


def columns(rows):
    """Header row (with 序號) and the column of every field this importer needs."""
    for top in range(min(8, len(rows) - 1)):
        if text(rows[top][0] if rows[top] else '') == '序號':
            break
    else:
        raise HTTPException(422, '找不到改價表表頭（「序號」欄）')
    upper, lower = rows[top], rows[top + 1] if top + 1 < len(rows) else []
    norm = lambda v: re.sub(r'\s+', '', text(v))

    def find(row, name, start=0):
        return next((i for i, v in enumerate(row) if i >= start and norm(v) == name), None)
    cols = {key: find(upper, name) for key, name in (('seq', '序號'), ('category', '推廣類別'), ('variant', '各款/非各款'),
                                                     ('hero', 'Hero/主題'), ('code', '產品編號'), ('brand', '品牌'), ('name', '名稱'))}
    cols['p1'] = find(lower, 'P1')
    short = find(upper, '短期推廣')
    if short is None:
        raise HTTPException(422, '改價表沒有「短期推廣」欄')
    cols['start'], cols['end'] = find(lower, '開始日期', short), find(lower, '結束日期', short)
    hk = find(upper, 'HK', short)
    cols['price'], cols['qty'] = (hk, hk + 1) if hk is not None else (None, None)
    for key, name in (('mix', '任擇'), ('note', '備註'), ('origin', '原產地'), ('new', '新產品'), ('barcode', '產品條碼')):
        cols[key] = find(lower, name, short)
    missing = [k for k in ('seq', 'category', 'code', 'name', 'p1', 'start', 'end', 'price') if cols.get(k) is None]
    if missing:
        raise HTTPException(422, '改價表缺少欄位：' + '、'.join(missing))
    return top + 2, cols


def common_name(names):
    """Longest text shared by every name (spaces ignored), e.g. 'Nespresso咖啡膠囊' for a range of capsules; '' when too short."""
    clean = [re.sub(r'\s+', '', n) for n in names if n]
    if len(clean) < 2:
        return ''
    first, best = min(clean, key=len), ''
    for size in range(len(first), 1, -1):
        for start in range(len(first) - size + 1):
            piece = first[start:start + size]
            if all(piece in other for other in clean):
                best = piece
                break
        if best:
            break
    best = best.strip('()（）-－/／ ')
    # 共同部分就是其中一款的全名（例如「意大利麵」與「意大利麵醬」）：只描述了一款，不採用。
    if len(set(clean)) > 1 and best in clean:
        return ''
    return best if len(best) >= 3 else ''


def variant_name(names):
    """三款以上：共同開頭＋各款不同部分＋共同結尾，例如「樂事原味／燒烤／黃瓜薯片」；看不出共同部分或太長時回 ''。"""
    clean = [re.sub(r'\s+', ' ', n).strip() for n in names if n]
    if len(clean) < 3:
        return ''
    prefix = os.path.commonprefix(clean)
    suffix = os.path.commonprefix([n[len(prefix):][::-1] for n in clean])[::-1]
    middles = [n[len(prefix):len(n) - len(suffix)].strip() for n in clean]
    if len((prefix + suffix).strip()) < 2 or not all(middles):
        return ''
    name = f"{prefix}{'／'.join(dict.fromkeys(middles))}{suffix}".strip()
    return name if len(name) <= 40 else ''


# 活動（推廣類別）→ 底圖版式（設計師海報：美酒薈萃、優鮮食材、會員賞、A3／A2 至優價）。
THEME_ROWS = {'value': [3, 3, 4], 'a2': [3, 5, 5, 5], 'member': [4, 4], 'frozen': [2, 4, 4], 'wine': [2, 4, 4]}


def material_for(categories, count):
    words = ' '.join(categories)
    theme = ('wine' if re.search(r'酒|wine', words, re.I) else 'frozen' if re.search(r'frozen|凍', words, re.I)
             else 'member' if '會員' in words else 'value')
    return theme if count <= sum(THEME_ROWS[theme]) else 'a2'


def hero_rows(material, slots, heroes):
    """每行商品數：標 H 的格（最多 2 格）放大在第一行；沒有 Hero 時用版式預設分行。"""
    heroes = min(heroes, 2)
    if not heroes or heroes >= slots:
        return None
    base = THEME_ROWS.get(material, THEME_ROWS['value'])
    if base[0] == heroes:
        return None                                  # 版式本身第一行就是大格（美酒、急凍）
    width = 5 if material == 'a2' else 4
    rest, rows = slots - heroes, []
    lines = -(-rest // width)
    for i in range(lines):
        rows.append(rest // lines + (1 if i < rest % lines else 0))
    return [heroes, *rows] if 1 + len(rows) <= 5 else None


def split_spec(name):
    name = re.sub(r'^\*[^*]{1,12}\*\s*', '', name or '')   # 改價表內部標記，例如「* 橙點 *」
    match = SPEC.search(name) or SPEC_TIGHT.search(name)
    return (name[:match.start()].strip(), match.group(1).strip()) if match else (name.strip(), '')


def item_categories(data, filename):
    """商品編號 → 品類（改價表的 ItemInfo 工作表：Itemcode、ItemCategory），用來分配負責核對的買手。"""
    rows = read_rows(data, filename, 'ItemInfo', required=False)
    if not rows:
        return {}
    header = [text(v) for v in rows[0]]
    if 'Itemcode' not in header or 'ItemCategory' not in header:
        return {}
    code, category = header.index('Itemcode'), header.index('ItemCategory')
    return {text(r[code]): text(r[category]) for r in rows[1:] if len(r) > max(code, category) and r[code]}


def parse_price_sheet(data, filename=''):
    rows = read_rows(data, filename)
    categories = item_categories(data, filename)
    first, c = columns(rows)
    get = lambda row, key: row[c[key]] if c.get(key) is not None and c[key] < len(row) else None
    sections, skipped, errors = [], [], []
    for number, row in enumerate(rows[first:], first + 1):
        code, category, seq = text(get(row, 'code')), text(get(row, 'category')), get(row, 'seq')
        if not code or code.startswith('('):
            # 有推廣類別及序號（要上海報）卻沒有產品編號：不可默默略過，須報錯讓採購補上。
            if not code and category and seq not in (None, '') and category.upper() != 'TVC' \
                    and '不出海報' not in text(get(row, 'note')) + text(get(row, 'variant')):
                name = text(get(row, 'name'))
                errors.append({'row': number, 'code': '', 'message': f"{name or '（沒有名稱）'}：沒有產品編號，不能上海報（請補上產品編號，或註明不出海報）"})
            continue
        item = {'row': number, 'code': code, 'name': text(get(row, 'name')), 'brand': text(get(row, 'brand')),
                'p1': money(get(row, 'p1')), 'price': money(get(row, 'price')), 'qty': text(get(row, 'qty')),
                'start': day(get(row, 'start')), 'end': day(get(row, 'end')), 'origin': text(get(row, 'origin')),
                'hero': text(get(row, 'hero')).lower() in HERO,
                'new': text(get(row, 'new')).upper() == 'Y' or text(get(row, 'hero')) in NEW or text(get(row, 'variant')) in NEW,
                'variants': text(get(row, 'variant')) == '各款', 'seq': seq, 'itemCategory': categories.get(code, '')}
        why = ('改價表註明不出海報' if '不出海報' in text(get(row, 'note')) + text(get(row, 'variant'))
               else 'TVC 活動不建立海報（同時屬其他活動的商品，例如至優價，已在該活動）' if category.upper() == 'TVC'
               else '沒有推廣類別及序號（只改價，不上海報）' if not category or seq in (None, '')
               else '沒有短期推廣 HK 價錢' if not text(get(row, 'price')) else None)
        if why:
            skipped.append({**item, 'category': category, 'reason': why})
            continue
        try:
            number_in_poster = float(text(seq))
        except ValueError:
            number_in_poster = None
        # 有填但不是有效金額（例如「待定」、「1$2」）：報錯，不可當成沒有價錢而略過（商品會默默不上海報）。
        problem = ('序號須為數字（例如 1、2、3）' if number_in_poster is None or number_in_poster <= 0
                   else f"短期推廣 HK 價錢「{text(get(row, 'price'))}」不是有效金額" if not item['price']
                   # 原價：有數字卻讀不出（例如「1$2」）才報錯；0、N/A 等仍當作沒有原價（只是不印劃線原價）。
                   else f"原價 P1「{text(get(row, 'p1'))}」不是有效金額" if re.search(r'\d', text(get(row, 'p1'))) and not item['p1']
                   and not re.fullmatch(r'0+(\.0+)?', text(get(row, 'p1')))
                   else '沒有短期推廣開始或結束日期' if not item['start'] or not item['end']
                   else '短期推廣結束日期早於開始日期' if item['end'] < item['start'] else None)
        if problem:
            errors.append({'row': number, 'code': code, 'message': f"{code} {item['name']}：{problem}"})
            continue
        section = next((s for s in sections if s['categories'] == [category]), None)
        if not section:
            section = {'categories': [category], 'slots': OrderedDict()}
            sections.append(section)
        section['slots'].setdefault(number_in_poster, []).append({**item, 'category': category})
    if not sections and errors:
        return {'posters': [], 'skipped': skipped, 'errors': errors, 'cycle': ''}
    if not sections:
        raise HTTPException(422, '改價表沒有可上海報的商品（需要推廣類別、序號及短期推廣價錢）')
    sections = merge_continuations(sections)
    stem = re.sub(r'\.(xlsb|xlsx)$', '', filename or '改價表', flags=re.I)
    cycle = (re.search(r'Cycle\s*\d+', stem) or [''])[0]
    posters = [p for section in sections for p in poster(section, cycle)]
    return {'posters': posters, 'skipped': skipped, 'errors': errors, 'cycle': cycle}


MAX_SLOTS = 18   # A2 最多 18 格
TEXT_LIMITS = {'name': 100, 'brand': 60}   # 與 campaigns 匯入及編輯器相同：名稱 100 字、品牌 60 字


def merge_continuations(sections):
    """A category whose 序號 continue the previous one (starting above 1, no repeats) belongs to the same poster;
    a run of such categories stays together and joins the category before it only while the poster fits 18 slots."""
    blocks = []
    for section in sections:
        numbers = set(section['slots'])
        block = blocks[-1] if blocks else None
        if block and min(numbers) > 1 and not numbers & block['numbers']:
            block['tail'].append(section)
            block['numbers'] |= numbers
        else:
            blocks.append({'head': section, 'tail': [], 'numbers': numbers})
    merged = []
    for block in blocks:
        parts = [block['head'], *block['tail']]
        size = lambda group: sum(len(s['slots']) for s in group)
        groups = [parts] if size(parts) <= MAX_SLOTS or not block['tail'] else [[block['head']], block['tail']]
        for group in groups:
            slots = OrderedDict()
            for s in group:
                slots.update(s['slots'])
            merged.append({'categories': [c for s in group for c in s['categories']], 'slots': slots})
    return merged


def poster(section, cycle):
    slots, notices = [], []
    for seq, items in sorted(section['slots'].items(), key=lambda pair: pair[0]):   # 按改價表填寫的序號排列
        prices = OrderedDict()
        for item in items:
            # 推廣日期不同的商品不能放同一格（否則較早結束的優惠會顯示較遲的日期）。
            prices.setdefault((item['price'], item['qty'], item['start'], item['end']), []).append(item)
        groups = list(prices.values())
        # 同一格兩款各自售價（各 1 件）＝兩件獨立售價；其他價錢不同的情況分開成多格。
        if (len(groups) == 2 and all(len(g) == 1 and g[0]['qty'] in ('1', '') for g in groups)
                and (groups[0][0]['start'], groups[0][0]['end']) == (groups[1][0]['start'], groups[1][0]['end'])):
            slots.append(slot(groups[0], seq, second=groups[1][0]))
        else:
            if len(groups) > 1:
                notices.append(({g[0]['row'] for g in groups}, f"序號 {text(seq)} 有不同價錢或推廣日期，已分開 {len(groups)} 格（第 {', '.join(str(g[0]['row']) for g in groups)} 行）"))
            slots.extend(slot(g, seq) for g in groups)
    slots.sort(key=lambda s: not s['hero'])           # Hero 格排最前，其餘按序號
    name = f"{cycle + ' ' if cycle else ''}{'／'.join(section['categories'])}"
    # 海報只印一個推廣期：日期不同的商品按推廣期分成不同海報，不會顯示商品沒有的日期。
    periods = OrderedDict()
    for s in slots:
        periods.setdefault((s['start'], s['end']), []).append(s)
    result = []
    for (start, end), group in periods.items():
        title = (name if len(periods) == 1 else f"{name}（{short_day(start)}至{short_day(end)}）")[:100]
        split = [f"推廣日期不同，已按推廣期分成 {len(periods)} 張海報（本張 {start} 至 {end}，{len(group)} 格）"] if len(periods) > 1 else []
        result.append({'name': title, 'categories': section['categories'],
                       'records': [{**s['record'], 'campaign': title, 'start': start, 'end': end, 'stores': STORES} for s in group],
                       'rows': [s['row'] for s in group],
                       # 每一格（供市場部分配商品到海報）：key＝主商品在改價表的行號
                       'slots': [{'key': str(s['row']), 'row': s['row'], 'hero': s['hero'], 'start': s['start'], 'end': s['end'],
                                  'promo': s['promo'], 'record': s['record'], 'notices': s['notices'], 'items': s['items']} for s in group],
                       'material': material_for(section['categories'], len(group)),
                       # 只列與本張海報的格有關的提醒
                       'notices': split + [message for rows, message in notices if rows & {s["row"] for s in group}] + [n for s in group for n in s['notices']]})
    return result


def poster_records(slots, title):
    """Standard sheet rows for a poster made of the given slots (Hero first, then the given order).
    A poster carries one promotion period: slots with different dates cannot share it."""
    periods = {(s['start'], s['end']) for s in slots}
    if len(periods) != 1:
        raise HTTPException(422, f"「{title}」的商品推廣日期不同（" + '、'.join(f'{a} 至 {b}' for a, b in sorted(periods)) +
                            '），一張海報只可有一個推廣期，請分開不同海報')
    if not 1 <= len(slots) <= MAX_SLOTS:
        raise HTTPException(422, f"「{title}」須有 1–{MAX_SLOTS} 格商品（目前 {len(slots)} 格）")
    (start, end), = periods
    for s in slots:   # 不可截斷：名稱末尾的型號或規格會丟失
        for field, label in (('name', '商品名稱'), ('brand', '品牌')):
            if len(str(s['record'].get(field) or '')) > TEXT_LIMITS[field]:
                raise HTTPException(422, f"第 {s['row']} 行的{label}有 {len(s['record'][field])} 字，最多 {TEXT_LIMITS[field]} 字，請縮短後再確認")
    ordered = sorted(slots, key=lambda s: not s['hero'])
    return [{**s['record'], 'campaign': title[:100], 'start': start, 'end': end, 'stores': STORES} for s in ordered]


def short_day(value):
    return f'{int(value[5:7])}月{int(value[8:10])}日'


def slot(items, seq, second=None):
    lead = items[0]
    names = [i['name'] for i in items]
    base, spec = split_spec(lead['name'])
    specs = list(dict.fromkeys(split_spec(n)[1] for n in names))
    if len(items) == 1:
        name = base
    else:
        # 多款同一格：先取各款名稱的共同部分作為整體名稱（例如 Nespresso咖啡膠囊）；三款以上看共同開頭及結尾
        # （樂事原味／燒烤／黃瓜薯片）；兩款列出兩個名稱。每一款都要能在名稱或規格裡認出。AI 可再改進，採購可修改。
        bases = [split_spec(n)[0] for n in names]
        name = (common_name(bases) or variant_name(bases)
                or ('／'.join(dict.fromkeys(bases)) if len(items) == 2 else f'{base} 等 {len(items)} 款'))
    # 各款規格不同：全部列出，例如「500g／300g（各款）」；超出欄位長度時留空並提醒（列出各款規格），不可截斷成部分規格。
    # 部分款式認不出規格：認得出的仍保留（不可連同丟掉），並提醒補上其餘款式的規格。
    known = [v for v in specs if v]
    suffix = '（各款）' if len(items) > 1 or lead['variants'] else ''
    spec = (specs[0] if len(specs) == 1 else '／'.join(known)) + suffix
    unknown = [n for n in names if not split_spec(n)[1]] if known else []
    too_long = len(spec) > 100
    if too_long:
        spec = suffix
    everyone = items + ([second] if second else [])
    p1 = sorted({float(i['p1']) for i in items if i['p1']})
    # 各款品牌不同：全部列出（海報及活動表都要看得到每個品牌），並提醒核對。
    brands = list(dict.fromkeys(i['brand'] for i in everyone if i['brand']))
    categories = list(dict.fromkeys(i['itemCategory'] for i in everyone if i['itemCategory']))
    # 名稱及品牌不截斷（末尾常是型號或規格）：檢查時提醒，確認分配時須縮短（確認頁按目前名稱即時提示），否則不建立任務。
    record = {'brand': '／'.join(brands), 'name': name, 'code': lead['code'], 'spec': spec[:100], 'price': lead['price'],
              'quantity': lead['qty'] or '1', 'originalPrice': money(p1[0]) if p1 else '', 'originalPriceMax': money(p1[-1]) if len(p1) > 1 else '',
              # 兩款獨立售價合併時，第二款的「新」標記、產地及 Hero 亦計入。
              'badge': '新' if any(i['new'] for i in everyone) else '', 'origin': next((i['origin'] for i in everyone if i['origin']), ''),
              'category': lead['itemCategory'] or (categories[0] if categories else '')}
    for number, item in enumerate(items[1:4], 2):
        record[f'code{number}'] = item['code']
    notices = []
    if len(items) > 4:
        # 同一格最多放 4 張商品圖：其餘款式仍計入「等 n 款」，但沒有圖片，須採購確認。
        notices.append(f"序號 {text(seq)} 有 {len(items)} 款，海報只放前 4 款圖片；未放圖片：" +
                       '、'.join(f"{i['code']} {i['name']}（第 {i['row']} 行）" for i in items[4:]))
    if too_long:
        notices.append(f"序號 {text(seq)} 各款規格太長，活動表規格欄放不下，請在海報上填寫：" +
                       '、'.join(f"{i['name']}：{split_spec(i['name'])[1] or '（沒有規格）'}" for i in items))
    if unknown:
        notices.append(f"序號 {text(seq)} 部分款式認不出規格（" + '、'.join(f"{n}：{split_spec(n)[1] or '認不出'}" for n in names) +
                       f"），活動表規格寫成「{spec}」，請補上或核對")
    if len(brands) > 1:
        notices.append(f"序號 {text(seq)} 各款品牌不同（" + '、'.join(f"{i['name']}：{i['brand']}" for i in everyone if i['brand']) +
                       f"），活動表品牌寫成「{record['brand']}」，請核對")
    # 一格只可有一個品類（決定由哪位買手核對）：各款品類不同時用第一款，並提醒，不可默默只留一個。
    if len(categories) > 1:
        notices.append(f"序號 {text(seq)} 各款品類不同（" + '、'.join(f"{i['name']}：{i['itemCategory']}" for i in everyone if i['itemCategory']) +
                       f"），活動表一格只可填一個品類（現用 {categories[0]}），請核對由哪位買手負責")
    # 同一格各款產地不同：海報一格只可顯示一個國旗（用第一款），提醒採購及市場部核對，不可默默只留一個。
    origins = list(dict.fromkeys(i['origin'] for i in everyone if i['origin']))
    if len(origins) > 1:
        notices.append(f"序號 {text(seq)} 各款產地不同（" + '、'.join(f"{i['name']}：{i['origin']}" for i in everyone if i['origin']) +
                       f"），海報一格只可顯示一個國旗（現用 {origins[0]}），請核對")
    if second:
        other = split_spec(second['name'])
        record.update(code2=second['code'], price2=second['price'], originalPrice2=second['p1'],
                      name=f"{base}／{other[0]}", quantity='1', spec='／'.join(dict.fromkeys(v for v in (split_spec(lead['name'])[1], other[1]) if v)))
    return {'record': record, 'hero': any(i['hero'] for i in everyone), 'row': lead['row'], 'start': lead['start'], 'end': lead['end'],
            'notices': notices, 'promo': lead.get('category', ''),
            'items': [{'code': i['code'], 'name': i['name'], 'brand': i['brand']} for i in (items + ([second] if second else []))]}


HEADERS = (('campaign', '活動名稱'), ('brand', '品牌'), ('name', '商品名稱'), ('code', 'code'), ('code2', 'code2'), ('code3', 'code3'), ('code4', 'code4'),
           ('spec', '規格'), ('price', '優惠總價'), ('quantity', '優惠件數'), ('price2', 'price2'), ('originalPrice', '原價'),
           ('originalPriceMax', '原價上限'), ('originalPrice2', 'originalPrice2'), ('badge', '促銷角標'), ('origin', '產地'),
           ('start', '開始日期'), ('end', '結束日期'), ('stores', '適用門店'), ('category', '品類'), ('layoutRows', '每行商品數'))


def poster_csv(records):
    """A standard activity sheet (same format as the template) for one poster."""
    out = io.StringIO()
    writer = csv.writer(out, lineterminator='\n')
    # 平均價取整只在有指定時才寫入此欄（改價表沒有指定，市場部可自選）；刪除線按記錄（沒有記錄時：有原價即加刪除線）。
    headers = HEADERS + ((('averageRounding', '平均價取整'),) if any(r.get('averageRounding') for r in records) else ()) \
        + tuple((key, label) for key, label in (('productid', 'Item_ID'), ('productid2', 'Item_ID2'), ('productid3', 'Item_ID3'), ('productid4', 'Item_ID4'))
                if any(r.get(key) for r in records))   # A3：每件那張圖的圖片庫 Item_ID
    writer.writerow([label for _, label in headers] + ['原價刪除線'])
    for record in records:
        strike = record.get('originalStrike', bool(record.get('originalPrice')))
        writer.writerow([(','.join(map(str, record[key])) if isinstance(record.get(key), list) else record.get(key, '')) for key, _ in headers]
                        + [('是' if strike else '否') if record.get('originalPrice') else ''])
    return out.getvalue().encode('utf-8-sig')
