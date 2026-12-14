"""Files MKT hands on after a POP is confirmed: all product images in the layout (zip) and the
final confirmed Excel (image filename, item code, barcode, POP Code, country flag) for POP production."""
from decimal import Decimal, ROUND_HALF_UP
import io
import json
import re
import zipfile

from fastapi import HTTPException
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill

try:
    from .archives import connect as archive_db
    from .product_library import lookup_items
    from .origin_flags import NAMES as FLAG_NAMES
    from .rules import code_key
except ImportError:
    from archives import connect as archive_db
    from product_library import lookup_items
    from origin_flags import NAMES as FLAG_NAMES
    from rules import code_key

def origin_text(node):
    """最終 Excel 的產地＝海報實際採用的產地（與核對相同）：選了國旗用國旗，否則用記下的活動表產地；
    只有國家代碼（例如 es）時寫成國家名稱，不可留空。"""
    if node.get('origin') or node.get('originName'):
        code, name = node.get('origin') or '', node.get('originName') or ''
    else:
        code, name = node.get('originSuggested') or '', node.get('originSuggestedName') or ''
    return name or FLAG_NAMES.get(str(code).lower(), code)


EXTENSIONS = {'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp'}


def latest_snapshot(campaign_id):
    db = archive_db()
    try:
        row = db.execute('SELECT snapshot FROM versions WHERE campaign_id=? ORDER BY sequence DESC LIMIT 1', (campaign_id,)).fetchone()
    finally:
        db.close()
    if not row:
        raise HTTPException(404, '此任務尚未保存海報')
    return json.loads(row['snapshot'])


def second_picture(node, pictures):
    """Resolve the independent price by picture ID even if the same asset is used twice."""
    if not node.get('price2') or len(pictures) != 2:
        return None
    if node.get('price2PictureId'):
        for picture in pictures:
            if picture.get('id') == node['price2PictureId']:
                return picture
    matches = [pic for pic in pictures if pic.get('productId') == node.get('price2ProductId')]
    return matches[0] if len(matches) == 1 else pictures[1]


def product_entries(project):
    """One entry per picture on the poster, in slot order (第 1 格 first)."""
    assets = {a.get('id'): a for a in project.get('products', []) if isinstance(a, dict)}
    goods = [n for n in project.get('nodes', []) if isinstance(n, dict) and n.get('type') == 'product']
    entries = []
    for slot, node in enumerate(goods, 1):
        pictures = node.get('pictures') or [{'productId': node.get('productId')}]
        second = second_picture(node, pictures)
        for index, picture in enumerate(pictures):
            asset = assets.get(picture.get('productId')) or {}
            entries.append({'slot': slot, 'picture': index + 1, 'second': picture is second, 'node': node, 'asset': asset, 'code': picture_code(node, picture, asset)})
    # 檔名（ZIP 及最終 Excel 共用）：同一格內不同圖片同名時加 -2、-3，同一張圖重複使用則同名。
    # 只差大小寫（Front.png／front.png）或 Unicode 寫法（Café 的 é 可為一個或兩個字元）亦算同名：
    # Windows／macOS 解壓時不分大小寫並統一 Unicode 寫法，會互相覆蓋。檔名一律寫成 NFC。
    import unicodedata
    fold = lambda value: unicodedata.normalize('NFKC', value).casefold()
    seen = {}
    for entry in entries:
        ref = entry['asset'].get('imageUrl')
        entry['digest'] = ref.get('assetHash') if isinstance(ref, dict) else None
        original = unicodedata.normalize('NFC', image_name(entry))
        stem = re.sub(r'\.(png|jpe?g|webp)$', '', original, flags=re.I)
        # 格號、分隔符、副檔名及重名後綴也佔用檔案系統的 255 位元組上限。
        extension = original[len(stem):]
        budget = 255 - len(f"{entry['slot']:02d}_") - max(map(len, EXTENSIONS.values()))
        def fit(suffix):
            return stem.encode('utf-8')[:budget - len(suffix)].decode('utf-8', errors='ignore').rstrip(' .') + suffix

        name, copy = fit(''), 1
        while (entry['slot'], fold(name)) in seen and seen[(entry['slot'], fold(name))] != entry['digest']:
            copy += 1
            name = fit(f'-{copy}')
        seen[(entry['slot'], fold(name))] = entry['digest']
        entry['stem'], entry['file'] = name, name + extension   # file：Excel 顯示（保留原副檔名）
    return entries


def picture_code(node, picture, asset):
    """每張圖的貨品編號：圖片上記錄的編號（匯入時寫入，調換次序不變）→ 素材 SKU → 按主圖／第二件獨立售價對應的組合編號。
    不按圖片位置推斷（調換前後次序後會錯配）。"""
    codes = node.get('groupCodes') or []
    if isinstance(picture.get('code'), str):   # 空字串＝活動表有貨號欄而留空，明確不印貨號（不改用素材 SKU）
        return picture['code'].strip()
    if picture.get('code'):
        return str(picture['code']).strip()
    if asset.get('sku'):
        return str(asset['sku']).strip()
    product = picture.get('productId')
    if product and product == node.get('productId'):
        return str(node.get('sku') or (codes[0] if codes else '') or '').strip()
    if product and product == node.get('price2ProductId') and len(codes) > 1:
        return str(codes[1]).strip()
    return ''


def safe_name(value, fallback):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(value or '')).strip(' .')
    return name[:120] or fallback


def image_name(entry):
    """Final product shot name: the library filename when the image came from the photo library."""
    asset = entry['asset']
    return safe_name(asset.get('filename') or asset.get('name'), f"商品{entry['slot']}-{entry['picture']}")


def delivered_file(entry, mime):
    """交付的檔名（不含格號前綴）：副檔名按實際圖片格式（front.jpg 存的是 PNG → front.png），最終 Excel 與 ZIP 一致。"""
    return entry['stem'] + EXTENSIONS.get(mime, '.png') if mime else entry['file']


def asset_mimes(db, entries):
    digests = sorted({e['digest'] for e in entries if e['digest']})
    if not digests:
        return {}
    return {r['hash']: r['mime'] for r in db.execute(f"SELECT hash,mime FROM assets WHERE hash IN ({','.join('?' * len(digests))})", digests)}


def images_zip(campaign_id, pop_code=None):
    project = latest_snapshot(campaign_id)
    entries = product_entries(project)
    if not entries:
        raise HTTPException(404, '海報上沒有商品圖片')
    db = archive_db()
    output, used = io.BytesIO(), {}   # 檔名 → 圖片校驗碼
    try:
        with zipfile.ZipFile(output, 'w', zipfile.ZIP_STORED) as archive:
            for entry in entries:
                digest = entry['digest']
                row = db.execute('SELECT mime,data FROM assets WHERE hash=?', (digest,)).fetchone() if digest else None
                if not row:
                    continue
                # 同一張圖在同一格用了兩次只放一次；不同圖片同名（例如都叫 front.png）已在 entry['file'] 加編號，全部保留。
                name = f"{entry['slot']:02d}_{delivered_file(entry, row['mime'])}"
                if name in used:
                    continue
                used[name] = digest
                archive.writestr(name, row['data'])
    finally:
        db.close()
    if not used:
        raise HTTPException(404, '找不到已保存的商品圖片，請在編輯器保存後再下載')
    return output.getvalue()


def as_text(sheet):
    """文字照原文保存，包括形似公式或 Excel 錯誤值的商品資料。"""
    for row in sheet.iter_rows():
        for cell in row:
            if isinstance(cell.value, str):
                cell.data_type = 's'


AMBIGUOUS = '（POS 有多個商品用此貨號，未帶出條碼）'


def barcodes_for(codes):
    """POS barcodes by item code (the poster's spelling); empty when the POS connection is not configured or fails.
    與匯入相同：貨號不分大小寫配對；同一貨號對應多個 POS 商品時不猜，標明歧義並在問題中列出。"""
    codes = sorted({c for c in codes if c})
    if not codes:
        return {}, None
    try:
        items = lookup_items([], codes)
    except HTTPException as exc:
        return {}, exc.detail
    by_code = {}
    for item in items.values():
        by_code.setdefault(code_key(item['code']), []).append(item)
    found, ambiguous, missing = {}, [], []
    for code in codes:
        matches = by_code.get(code_key(code), [])
        if len(matches) > 1:
            ambiguous.append(code)
            found[code] = [AMBIGUOUS]
        elif matches and matches[0]['barcodes']:
            found[code] = matches[0]['barcodes']
        else:
            missing.append(code)
    problems = []
    if ambiguous:
        problems.append(f"貨號 {'、'.join(ambiguous)} 在 POS 對應多個商品，請核對 POS 資料後補上條碼")
    if missing:
        problems.append(f"貨號 {'、'.join(missing)} 未查得條碼，請核對 POS 資料後補上")
    return found, '；'.join(problems) or None


HEADERS = ['排位', '商品名稱', '規格', '貨品編號 (Item Code)', '條碼 (Barcode)', '最終版產品圖片檔名 (Finalized Product Shot Name)', 'POP Code', '產地國旗 (Country Flag)'] + [
    '品牌', '完整商品名稱', '優惠總價', '優惠件數', '每件售價（海報）', '原價', '原價上限', '促銷角標', '商品類別', 'Item_ID', '圖片庫商品名稱', '原價刪除線']


def amount(value):
    raw = str(value or '').strip()
    return Decimal(raw) if re.fullmatch(r'[0-9]{1,7}(?:[.][0-9]{1,2})?', raw) else None


def product_details(entry):
    node, asset, second = entry['node'], entry['asset'], entry['second']
    name = str(node.get('name') or asset.get('name') or '').strip()
    brand, spec = (str(node.get(k) or '').strip() for k in ('brand', 'spec'))
    full = name
    if brand and not re.match(re.escape(brand) + r'(?=$|[\s/／㐀-鿿])', name, re.I):
        full = f'{brand} {full}'.strip()
    if spec and not full.casefold().endswith(spec.casefold()):
        full = f'{full} {spec}'.strip()
    total = amount(node.get('price2' if second else 'price'))
    original = amount(node.get('originalPrice2' if second else 'originalPrice'))
    qty = node.get('quantity') or 1
    unit = total
    if total and isinstance(qty, int) and qty > 1:
        step = {'integer': '1', 'cent': '.01'}.get(node.get('averageRounding'), '.1')
        average = total / qty
        unit = average.quantize(Decimal(step), ROUND_HALF_UP) or max(Decimal('.01'), average.quantize(Decimal('.01'), ROUND_HALF_UP))
    return [brand, full, total, qty, unit, original, amount(node.get('originalPriceMax')), node.get('badge'),
            node.get('category'), str(asset.get('externalId') or ''), asset.get('name'),
            ('是' if node.get('originalStrike') else '否') if original else None]



def final_excel(campaign_id, item):
    project = latest_snapshot(campaign_id)
    entries = product_entries(project)
    barcodes, problem = barcodes_for(e['code'] for e in entries)
    db = archive_db()
    try:
        mimes = asset_mimes(db, entries)
    finally:
        db.close()
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = '最終確認版'
    sheet.append(HEADERS)
    for entry in entries:
        node = entry['node']
        sheet.append([entry['slot'], node.get('name', ''), node.get('spec', ''), entry['code'],
                      '／'.join(barcodes.get(entry['code'], [])), delivered_file(entry, mimes.get(entry['digest'])), item.get('pop_code') or '',
                      origin_text(node)] + product_details(entry))   # 產地：未顯示國旗時沿用活動表產地
    for cell in sheet[1]:
        cell.font = Font(bold=True, color='FFFFFF')
        cell.fill = PatternFill('solid', fgColor='296B47')
        cell.alignment = Alignment(wrap_text=True, vertical='center')
    for column, width in zip('ABCDEFGHIJKLMNOPQRST', (6, 36, 16, 18, 22, 40, 22, 16, 20, 54, 14, 12, 20, 12, 14, 18, 18, 16, 36, 14)):
        sheet.column_dimensions[column].width = width
    for row in sheet.iter_rows(min_row=2):
        for cell in row:
            if cell.column in (11, 13, 14, 15):
                cell.number_format = '0.00'
            elif cell.column not in (1, 12):
                cell.number_format = '@'
            if cell.column in (2, 10, 19):
                cell.alignment = Alignment(wrap_text=True, vertical='center')
    sheet.auto_filter.ref = sheet.dimensions
    sheet.freeze_panes = 'A2'
    info = workbook.create_sheet('活動資料')
    campaign = project.get('campaign') or {}
    for label, value in (('任務編號', item.get('code')), ('POP Code', item.get('pop_code')), ('活動名稱', campaign.get('name')),
                         ('活動日期', f"{campaign.get('start', '')} 至 {campaign.get('end', '')}"), ('適用門店', campaign.get('stores')),
                         ('狀態', item.get('statusName')), ('批核人', item.get('confirmed_by_name') or '—'),
                         ('條碼', f'未能從 POS 帶出：{problem}' if problem else '按貨品編號從 POS 帶出')):
        info.append([label, value or ''])
    info.column_dimensions['A'].width = 12
    info.column_dimensions['B'].width = 60
    for ws in (sheet, info):
        as_text(ws)
    output = io.BytesIO()
    workbook.save(output)
    return output.getvalue()
