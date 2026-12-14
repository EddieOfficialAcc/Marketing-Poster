"""推廣週期日曆（Promotion Cycle Calendar）→ 活動。

每個年份工作表一行一週：
  大周（香港／澳門）：「推廣日數」有 14／21 日 → 恆常推廣週期 + 主題推廣，交表日期為「Poster 產品名單交至市場部」。
  FoodVille 大周：同一行的 FoodVille 主題推廣／額外 End 架，日期及交表日期跟大周。
  小周：「推廣日數」7 日的至優價／超抵價；交表日期寫「跟大周」時用同一行大周的交表日期。
TVC 不出海報，不建立活動。沒有交表日期的行（例如週期的第二週、#REF!）略過並列出原因。
"""
import io
import re
from datetime import date, datetime, timedelta

from fastapi import HTTPException
from openpyxl import load_workbook

# 欄位按表頭文字找（各年份工作表的欄位位置不同：2025 年少了第一欄）。
HEADERS = {'week': '周次', 'start': '開始日期', 'end': '結束日期'}
# 每種活動預設需要的宣傳物料（市場部之後可在「活動與物料」修改）。
MATERIALS = {'big': ['value', 'a2'], 'fv': ['value', 'wine', 'frozen'], 'small': ['value']}
KIND_NAMES = {'big': '大周', 'fv': 'FoodVille 大周', 'small': '小周'}


def text(value):
    return ' '.join(str(value).split()) if value is not None else ''


def day(value):
    """Excel 日期，或寫成文字的日期（2027-01-08、2027/1/8）；其他 → None。"""
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    match = re.fullmatch(r'(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:\s+00:00(?::00)?)?', text(value))
    if match:
        try:
            return date(*map(int, match.groups()))
        except ValueError:
            return None
    return None


def count(value):
    """推廣日數 → (日數, 問題)。空白 → (0, None)；數值或寫成文字的整數（"14"）照用；小數、負數或其他文字報問題，不截斷亦不無聲略過。"""
    if value is None or isinstance(value, str) and not text(value):
        return 0, None
    if isinstance(value, str) and re.fullmatch(r'\d+(\.0+)?', text(value)):
        value = float(text(value))
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value == int(value) and value >= 0:
        return int(value), None
    return 0, f'推廣日數「{text(value)}」不是正整數'


def cycle_label(value):
    """週期欄：數字 → 'Cycle 5'；文字（如 CNY 1）照用；0、#REF!、空白 → ''。"""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return f'Cycle {int(value)}' if value > 0 else ''
    value = text(value)
    return '' if not value or value.startswith('#') else value


def year_sheets(workbook):
    return sorted((ws.title for ws in workbook.worksheets if re.fullmatch(r'\d{4}', ws.title.strip())), reverse=True)


def columns(ws):
    """(表頭行號, {key: 欄號})。大周／小周各有「推廣日數」及「Poster 產品名單交至市場部」，按出現次序分配。"""
    for row in ws.iter_rows(min_row=1, max_row=10):
        names = [text(c.value) for c in row]
        if '開始日期' not in names:
            continue
        found = {key: names.index(label) for key, label in HEADERS.items() if label in names}
        days = [i for i, n in enumerate(names) if n.replace(' ', '') == '推廣日數']
        deadlines = [i for i, n in enumerate(names) if 'Poster產品名單' in n.replace(' ', '')]
        cycles = [i for i, n in enumerate(names) if n == '周期']
        theme = next((i for i, n in enumerate(names) if n.startswith('主題推廣')), None)
        regular = next((i for i, n in enumerate(names) if n == '恆常推廣'), None)
        fv = [i for i, n in enumerate(names) if n.replace(' ', '').startswith('FoodVille')]
        if len(days) < 2 or len(deadlines) < 2 or None in (theme, regular) or len(found) < 3:
            break
        found.update(big_days=days[0], small_days=days[1], big_deadline=deadlines[0], small_deadline=deadlines[1],
                     regular=regular, theme=theme, small_cycle=cycles[0] if cycles else None,
                     fv_theme=fv[0] if fv else None, fv_end=fv[1] if len(fv) > 1 else None,
                     note=found['week'] - 1 if found['week'] > 0 else None)   # 節日在周次左邊一欄；周次是第一欄時沒有節日欄
        return row[0].row, found
    raise HTTPException(422, '找不到推廣週期日曆的表頭（周次、開始日期、推廣日數、Poster 產品名單交至市場部）')


def parse(data, sheet=None, today=None):
    """{'sheet', 'sheets', 'activities': [...], 'skipped': [...]}；交表日期已過或已結束的活動不匯入。"""
    today = today or date.today()
    try:
        workbook = load_workbook(io.BytesIO(data), data_only=True, read_only=False)
    except Exception:
        raise HTTPException(422, '無法讀取推廣週期日曆，請上傳 .xlsx 檔案') from None
    sheets = year_sheets(workbook)
    if not sheets:
        raise HTTPException(422, '日曆內沒有以年份命名的工作表（例如 2027）')
    sheet = sheet or sheets[0]
    if sheet not in sheets:
        raise HTTPException(422, f'找不到工作表「{sheet}」')
    ws = workbook[sheet]
    header, col = columns(ws)
    activities, skipped, seen = [], [], {}

    def cell(row, key):
        index = col.get(key)
        return row[index] if index is not None and index < len(row) else None

    def add(kind, start, days, deadline, name, note, row_no):
        end = start + timedelta(days=days - 1)
        label, key = f"{start:%Y-%m-%d} {KIND_NAMES[kind]}", f'{kind}:{start:%Y-%m-%d}'
        if not deadline:
            skipped.append({'row': row_no, 'name': label, 'reason': '沒有「Poster 產品名單交至市場部」日期'})
        elif deadline > end:
            # 交表日期晚於整個推廣期：提醒在活動結束後才出現（已結束的活動不列入待交表），等於沒有提醒。
            skipped.append({'row': row_no, 'name': label, 'reason': f'交表日期 {deadline:%Y-%m-%d} 晚於推廣結束日期 {end:%Y-%m-%d}，請核對日曆'})
        elif end < today:
            skipped.append({'row': row_no, 'name': label, 'reason': '推廣期已結束'})
        elif deadline < today:
            skipped.append({'row': row_no, 'name': label, 'reason': f'交表日期 {deadline:%Y-%m-%d} 已過'})
        elif key in seen:
            # 同一開始日期及種類＝同一活動（calendar_key 唯一）：重複的周次只取第一個可匯入的行，預覽及匯入一致，不會在寫入時撞唯一索引；
            # 被略過的行（例如缺交表日期）不佔用，後面資料完整的行仍可匯入。
            skipped.append({'row': row_no, 'name': label, 'reason': f'與第 {seen[key]} 行重複（同一開始日期及種類）'})
        else:
            seen[key] = row_no
            activities.append({'key': key, 'kind': kind, 'name': name[:100], 'start': f'{start:%Y-%m-%d}',
                               'end': f'{end:%Y-%m-%d}', 'deadline': f'{deadline:%Y-%m-%d}', 'materials': MATERIALS[kind], 'note': note[:500]})

    for row_no, row in enumerate(ws.iter_rows(min_row=header + 1, values_only=True), header + 1):
        raw_start = cell(row, 'start')
        start = day(raw_start)
        if not start:
            # 有推廣日數（是活動行）而開始日期認不出：列出原因，不可整行無聲消失；說明、空白等其他行照舊略過。
            if any(text(cell(row, k)) for k in ('big_days', 'small_days')):
                skipped.append({'row': row_no, 'name': text(raw_start)[:40] or f'第 {row_no} 行', 'reason': '開始日期不是有效日期（請用 Excel 日期或 YYYY-MM-DD）'})
            continue
        short = f'{start.month}/{start.day}'
        holiday = text(cell(row, 'note'))
        big_deadline = day(cell(row, 'big_deadline'))
        big_days, problem = count(cell(row, 'big_days'))
        if problem:
            skipped.append({'row': row_no, 'name': f"{start:%Y-%m-%d} {KIND_NAMES['big']}", 'reason': problem})
        if big_days:
            regular, theme = cycle_label(cell(row, 'regular')), text(cell(row, 'theme'))
            name = ' · '.join(filter(None, [f'{short} 恆常推廣' + (f' {regular}' if regular else ''), theme]))
            note = '；'.join(filter(None, [f'推廣週期日曆 {sheet}：大周 {big_days} 日', holiday and f'節日：{holiday}']))
            add('big', start, big_days, big_deadline, name, note, row_no)
            fv_theme, fv_end = text(cell(row, 'fv_theme')), text(cell(row, 'fv_end'))
            if fv_theme or fv_end:
                name = f'{short} FoodVille 主題推廣' + (f' · {fv_theme}' if fv_theme else '') + (f'（End 架：{fv_end}）' if fv_end else '')
                add('fv', start, big_days, big_deadline, name,
                    f'推廣週期日曆 {sheet}：FoodVille 大周 {big_days} 日（另有美酒＋急凍海報）', row_no)
        small_days, problem = count(cell(row, 'small_days'))
        if problem:
            skipped.append({'row': row_no, 'name': f"{start:%Y-%m-%d} {KIND_NAMES['small']}", 'reason': problem})
        if small_days:
            raw = cell(row, 'small_deadline')
            deadline = big_deadline if text(raw) == '跟大周' else day(raw)
            cycle = cycle_label(cell(row, 'small_cycle'))
            name = f'{short} 至優價／超抵價（{small_days}日）' + (f' {cycle}' if cycle else '')
            add('small', start, small_days, deadline, name,
                '；'.join(filter(None, [f'推廣週期日曆 {sheet}：小周 {small_days} 日' + ('（交表跟大周）' if text(raw) == '跟大周' else ''),
                                        holiday and f'節日：{holiday}'])), row_no)
    return {'sheet': sheet, 'sheets': sheets, 'activities': activities, 'skipped': skipped}
