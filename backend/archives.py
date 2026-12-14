"""Campaign snapshots, explicit campaign deletion, and shared image storage."""
import base64
import hashlib
import io
import json
import os
import re
import sqlite3
import uuid
import time
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response
from PIL import Image, UnidentifiedImageError
from starlette.concurrency import run_in_threadpool

router = APIRouter()
MAX_PAYLOAD = 180 * 1024 * 1024
MAX_SIDE, MAX_PIXELS = 16384, 100_000_000   # 與 src/sizing.js 相同
Image.MAX_IMAGE_PIXELS = 130_000_000        # 印刷級海報不是解壓炸彈
MAX_METADATA = 2 * 1024 * 1024
PENDING_TTL = 7 * 86400
PENDING_BUDGET = 3 * 1024 * 1024 * 1024


def connect():
    root = Path(os.environ.get('POSTER_DATA_DIR', './data'))
    root.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(root / 'archives.sqlite3', timeout=30)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    db.execute('PRAGMA journal_mode=WAL')
    db.executescript('''
      CREATE TABLE IF NOT EXISTS assets(hash TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS asset_info(hash TEXT PRIMARY KEY REFERENCES assets(hash) ON DELETE CASCADE,
        bytes INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_assets(hash TEXT PRIMARY KEY REFERENCES assets(hash) ON DELETE CASCADE, touched REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS deleted_campaigns(
        campaign_id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL, deleted_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deleted_versions(
        id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        deleted_at TEXT NOT NULL, deleted_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS versions(
        id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        revision INTEGER NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL,
        confirmed_by TEXT, digest TEXT NOT NULL, snapshot TEXT NOT NULL,
        poster_hash TEXT REFERENCES assets(hash),
        UNIQUE(campaign_id, sequence), UNIQUE(campaign_id, digest));
    ''')
    return db


def page_dimensions(project):
    page=project.get('page', {'width':1800,'height':2560,'unit':'px','dpi':150})
    try:
        w,h,dpi=page['width'],page['height'],page['dpi']
        assert all(type(v) in (int,float) for v in (w,h,dpi))
        assert page['unit'] in ('px','mm') and 72<=dpi<=600 and w>0 and h>0
        if page['unit']=='mm': w,h=w*dpi/25.4,h*dpi/25.4
        w,h=int(w+.5),int(h+.5)
        assert 200<=w<=MAX_SIDE and 200<=h<=MAX_SIDE and w*h<=MAX_PIXELS and .4<=w/h<=2.5
        return w,h
    except (KeyError,TypeError,ValueError,OverflowError,AssertionError):
        raise HTTPException(422,'海報尺寸不正確或超出限制')


# 生成海報可選「輸出清晰度」1×／2×／3×（src/sizing.js exportInfo）：倍數受每邊 16384 px 及 1 億像素上限限制。
EXPORT_FACTORS = (1, 2, 3)
# 印刷級海報 PNG 可達 1 億像素（印刷部要求檔案可達約 200 MB）。
POSTER_LIMIT = 220 * 1024 * 1024


def poster_sizes(project):
    """Pixel sizes a generated poster may have: the page size at each export quality, capped like the editor."""
    w, h = page_dimensions(project)
    limit = min(MAX_SIDE / w, MAX_SIDE / h, (MAX_PIXELS / (w * h)) ** .5)

    def size(f):
        # 與 src/sizing.js exportInfo 相同：四捨五入後超出上限時改為向下取整。
        width, height = int(w * f + .5), int(h * f + .5)
        if width * height > MAX_PIXELS or width > MAX_SIDE or height > MAX_SIDE:
            width, height = int(w * f), int(h * f)
        return width, height
    return {size(max(1, min(k, limit))) for k in EXPORT_FACTORS}


FORMAT_MIMES = {'PNG': 'image/png', 'JPEG': 'image/jpeg', 'WEBP': 'image/webp'}


IMAGE_PIXELS = 50_000_000   # 商品圖、底圖等；海報按版面可達 MAX_PIXELS（1 億）


def validate_image_bytes(data, mime, limit, expected_size=None, max_pixels=IMAGE_PIXELS):
    """檢查存檔圖片；返回 ((寬, 高), 實際 MIME)。
    標示格式與內容不符（例如圖庫中副檔名為 .jpg 的 PNG）時按實際格式保存，不再拒絕；錯誤訊息寫明原因。"""
    if len(data)>limit:
        raise HTTPException(413,'存檔圖片超出大小限制')
    try:
        with Image.open(io.BytesIO(data)) as image:
            actual=FORMAT_MIMES.get(image.format)
            dimensions=image.size
            image.verify()
    except (ValueError,OSError,UnidentifiedImageError,Image.DecompressionBombError) as exc:
        raise HTTPException(422,'存檔圖片損壞，無法讀取；請重新上傳該圖片') from exc
    if not actual:
        raise HTTPException(422,'存檔圖片須為 PNG、JPG 或 WebP')
    width,height=dimensions
    if expected_size is not None:
        if actual!='image/png' or dimensions not in expected_size:
            wanted='、'.join(f'{w}×{h}' for w,h in sorted(expected_size))
            raise HTTPException(422,f'海報圖片尺寸 {width}×{height} 與版面不符（應為 {wanted}）；請重新生成海報預覽後再提交')
    elif width*height>max_pixels:
        raise HTTPException(422,f'圖片 {width}×{height} 超過 {max_pixels//10_000} 萬像素，請縮小後再使用')
    return dimensions,actual


def image_asset(value, *, poster=False, expected_size=frozenset({(1800,2560)})):
    if not isinstance(value,str):raise HTTPException(422,'存檔圖片格式不正確')
    match=re.fullmatch(r'data:(image/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)',value or '')
    if not match:raise HTTPException(422,'存檔圖片必須為 PNG、JPG 或 WebP 內嵌資料')
    try:
        data=base64.b64decode(match[2],validate=True)
    except ValueError as exc:
        raise HTTPException(422,'存檔圖片損壞，無法讀取；請重新上傳該圖片') from exc
    _,mime=validate_image_bytes(data,match[1],POSTER_LIMIT if poster else 12*1024*1024,expected_size if poster else None)
    return hashlib.sha256(data).hexdigest(),mime,data


def valid_hash(value):
    return isinstance(value, str) and re.fullmatch(r'[0-9a-f]{64}', value) is not None


def cleanup_pending_assets():
    db = connect()
    try:
        with db:
            # Only uploads not yet attached to a version are eligible. Legacy
            # assets never enter this table, so historical snapshots are safe.
            db.execute('DELETE FROM assets WHERE hash IN (SELECT hash FROM pending_assets WHERE touched<?)', (time.time()-PENDING_TTL,))
    finally:
        db.close()


def check_assets(hashes):
    cleanup_pending_assets()
    db = connect()
    try:
        missing = []
        with db:
            for digest in hashes:
                if not db.execute('SELECT 1 FROM assets WHERE hash=?',(digest,)).fetchone():
                    missing.append(digest)
                else:
                    db.execute('UPDATE pending_assets SET touched=? WHERE hash=?',(time.time(),digest))
        return {'missing': missing}
    finally:
        db.close()


def upload_asset(digest, mime, data):
    if hashlib.sha256(data).hexdigest()!=digest:
        raise HTTPException(422,'圖片校驗碼不一致，請重新上傳')
    # 海報 PNG 可達 1 億像素：此處先接受，存檔時才按「海報／一般圖片」分別核對尺寸。
    png=mime=='image/png'
    (width,height),mime=validate_image_bytes(data,mime,POSTER_LIMIT if png else 12*1024*1024,max_pixels=MAX_PIXELS if png else IMAGE_PIXELS)
    db=connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT 1 FROM assets WHERE hash=?',(digest,)).fetchone():
                used=db.execute('SELECT COALESCE(SUM(i.bytes),0) FROM pending_assets p JOIN asset_info i ON i.hash=p.hash').fetchone()[0]
                if used+len(data)>PENDING_BUDGET:
                    raise HTTPException(413,'未完成存檔的圖片已超過容量上限，請先完成活動存檔')
                db.execute('INSERT INTO assets VALUES(?,?,?)',(digest,mime,data))
                db.execute('INSERT INTO pending_assets VALUES(?,?)',(digest,time.time()))
            db.execute('INSERT OR IGNORE INTO asset_info VALUES(?,?,?,?)',(digest,len(data),width,height))
            db.execute('UPDATE pending_assets SET touched=? WHERE hash=?',(time.time(),digest))
        return {'assetHash':digest}
    finally:
        db.close()


def asset_writer(request):
    """市場部編輯，或採購在核對模式保存更新後的海報。"""
    if not {'edit', 'submit'} & set(request.state.user['permissions']):
        raise HTTPException(403, '只有市場部可以編輯海報')


@router.post('/api/archive-assets/check')
async def asset_check(request: Request):
    asset_writer(request)
    body=bytearray()
    async for chunk in request.stream():
        if len(body)+len(chunk)>32*1024:raise HTTPException(413,'圖片清單過大')
        body.extend(chunk)
    try:
        hashes=json.loads(body)['hashes']
        if not isinstance(hashes,list) or len(hashes)>200 or any(not valid_hash(h) for h in hashes):raise ValueError()
    except (ValueError,TypeError,KeyError):
        raise HTTPException(422,'圖片清單格式不正確')
    return await run_in_threadpool(check_assets,list(dict.fromkeys(hashes)))


@router.put('/api/archive-assets/{digest}')
async def asset_upload(digest: str, request: Request):
    asset_writer(request)
    if not valid_hash(digest):raise HTTPException(422,'圖片校驗碼不正確')
    mime=request.headers.get('content-type','').split(';')[0]
    if mime not in {'image/png','image/jpeg','image/webp'}:raise HTTPException(415,'僅支援 PNG、JPG、WebP')
    body=bytearray()
    async for chunk in request.stream():
        if len(body)+len(chunk)>(POSTER_LIMIT if mime=='image/png' else 24*1024*1024):raise HTTPException(413,'單次圖片上傳不可超過 220 MB（JPG／WebP 24 MB）')
        body.extend(chunk)
    return await run_in_threadpool(upload_asset,digest,mime,bytes(body))


def check_project(project, confirmed):
    if not isinstance(project, dict) or project.get('schema') != 1:
        raise HTTPException(422, '專案格式不正確')
    output_w,output_h=page_dimensions(project)
    canvas_w=output_w/2 if project.get("canvasSpace")==2 else 900
    canvas_h=output_h/2 if project.get("canvasSpace")==2 else 900*output_h/output_w
    campaign = project.get('campaign')
    if not isinstance(campaign, dict) or not isinstance(campaign.get('name'), str):
        raise HTTPException(422, '缺少活動資料')
    if type(project.get('revision')) is not int or project['revision'] < 1:
        raise HTTPException(422, '版本號不正確')
    assets, nodes = project.get('products'), project.get('nodes')
    if not isinstance(assets, list) or not isinstance(nodes, list) or len(assets) > 100 or len(nodes) > 100:
        raise HTTPException(422, '商品或元素資料不正確')
    ids = set()
    for asset in assets:
        if not isinstance(asset, dict) or not isinstance(asset.get('id'), str) or asset['id'] in ids:
            raise HTTPException(422, '商品圖片索引不正確')
        ids.add(asset['id'])
    icons = project.get('icons', [])
    if not isinstance(icons, list) or len(icons)>50:
        raise HTTPException(422, '標識索引不正確')
    icon_ids = set()
    for asset in icons:
        if (not isinstance(asset, dict) or not isinstance(asset.get('id'), str) or asset['id'] in icon_ids
            or not isinstance(asset.get('name'), str) or len(asset['name'])>200
            or any(type(asset.get(k)) not in (int,float) or not 0<asset[k]<=50000000 for k in ('width','height'))):
            raise HTTPException(422, '標識素材不正確')
        icon_ids.add(asset['id'])
    for node in nodes:
        if not isinstance(node, dict):
            raise HTTPException(422, '海報元素不正確')
        if node.get('type') == 'imageIcon' and node.get('iconId') not in icon_ids:
            raise HTTPException(422, '缺少海報引用的標識圖片')
        if node.get('type') == 'product':
            if node.get('cardStyle', 'classic') not in ('classic', 'retail') or node.get('averageRounding', 'tenth') not in ('integer', 'tenth', 'cent'):
                raise HTTPException(422, '商品版式或平均價規則無效')
            for key in ('originalPrice', 'originalPriceMax'):
                value = node.get(key)
                if value and (not re.fullmatch(r'\d{1,7}(\.\d{1,2})?', str(value)) or Decimal(str(value)) <= 0):
                    raise HTTPException(422, '原價格式無效')
            if node.get('originalPriceMax') and (not node.get('originalPrice') or Decimal(str(node['originalPriceMax'])) < Decimal(str(node['originalPrice']))):
                raise HTTPException(422, '原價區間無效')
            if node.get('price2'):
                value = str(node['price2'])
                paired_pics = node.get('pictures')
                if (not re.fullmatch(r'\d{1,7}(\.\d{1,2})?', value) or Decimal(value) <= 0
                    or node.get('quantity') != 1 or not isinstance(paired_pics, list) or len(paired_pics) != 2
                    or not any(isinstance(p, dict) and p.get('productId') == node.get('price2ProductId') for p in paired_pics)):
                    raise HTTPException(422, '第二件獨立售價或對應商品無效')
            if node.get('originalPrice2'):
                value = str(node['originalPrice2'])
                if (not node.get('price2') or not node.get('originalPrice')
                    or not re.fullmatch(r'\d{1,7}(\.\d{1,2})?', value) or Decimal(value) <= 0):
                    raise HTTPException(422, '第二件原價無效')
            regions = node.get('regions', {})
            if not isinstance(regions, dict):
                raise HTTPException(422, '商品區域格式無效')
            for key, box in regions.items():
                if (key not in ('image','name','spec','original','price') or not isinstance(box, dict)
                    or any(type(box.get(k)) not in (float,int) or not 0 <= box[k] <= 1 for k in ('x','y','w','h'))
                    or box['w'] <= 0 or box['h'] <= 0 or box['x']+box['w'] > 1.00001 or box['y']+box['h'] > 1.00001):
                    raise HTTPException(422, '商品區域超出組件')
            pics = node.get('pictures', [{'productId': node.get('productId')}])
            if not isinstance(pics, list) or not 1 <= len(pics) <= 6 or any(not isinstance(p, dict) or p.get('productId') not in ids for p in pics):
                raise HTTPException(422, '缺少海報引用的商品圖片')
    if not confirmed:
        return
    try:
        assert campaign['name'].strip() and campaign['stores'].strip()
        assert date.fromisoformat(campaign['start']) <= date.fromisoformat(campaign['end'])
        assert project.get('reviewedRevision') == project['revision']
        if any(not n.get('imageOnly') and n.get('pdfOcr') and n.get('pdfReview') is not True for n in nodes):
            raise HTTPException(422, '請先核對 PDF 自動識別的商品資料')
        goods = [n for n in nodes if n.get('type') == 'product']
        assert goods or (project.get('template')=='custom' and project.get('background') and project.get('posterReuse') and nodes)
        for node in goods:
            if node.get('imageOnly') is True:
                continue
            assert node['name'].strip()
            assert re.fullmatch(r'\d{1,7}(\.\d{1,2})?', str(node['price']))
            assert Decimal(str(node['price'])) > 0
            assert type(node['quantity']) is int and 1 <= node['quantity'] <= 99
        for node in nodes:
            assert all(type(node[k]) in (int, float) for k in ('x', 'y', 'w', 'h'))
            assert 0 <= node['x'] < canvas_w and 0 <= node['y'] < canvas_h
            assert node['w'] > 0 and node['h'] > 0
            assert node['x'] + node['w'] <= canvas_w+0.00001 and node['y'] + node['h'] <= canvas_h+0.00001
        if project.get('template') not in ('clean', 'retail'):
            assert project.get('background') or project.get('templateImage')
    except (AssertionError, KeyError, ValueError, TypeError, AttributeError, InvalidOperation) as exc:
        raise HTTPException(422, '確認前須完成活動、商品、價格、日期、底圖及版本校對') from exc


def workflow_guard(campaign_id, enforce=True):
    """Refuse changes to a poster locked by the workflow (423). Imported lazily: workflow imports this module."""
    try:
        from .workflow import ensure_editable
    except ImportError:
        from workflow import ensure_editable
    ensure_editable(campaign_id, enforce)


def lock_guard(campaign_id, user):
    try:
        from .workflow import edit_lock_guard
    except ImportError:
        from workflow import edit_lock_guard
    edit_lock_guard(campaign_id, user)


def review_check(campaign_id, user, project):
    try:
        from .workflow import check_review_save
    except ImportError:
        from workflow import check_review_save
    return check_review_save(campaign_id, user, project)


BOOKKEEPING = ('revision', 'reviewedRevision', 'savedBy', 'confirmedBy', 'history', 'parentArchiveId')


def content_fingerprint(snapshot):
    """Hash of the poster content, ignoring bookkeeping that changes on every open or save
    (opening in the editor adds a history entry and records the archive it came from)."""
    content = {k: v for k, v in snapshot.items() if k not in BOOKKEEPING}
    return hashlib.sha256(json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def same_content(a, b):
    return content_fingerprint(a) == content_fingerprint(b)


def saved_summary(row):
    """存檔回應：版本摘要＋內容指紋（頁面確認時送回「我核對的是這份內容」，伺服器據此拒絕已過時的確認）。"""
    return {**summary(row), 'contentDigest': content_fingerprint(json.loads(row['snapshot']))}


def summary(row):
    return {k: row[k] for k in ('id', 'campaign_id', 'sequence', 'revision', 'name', 'created_at', 'confirmed_by', 'digest', 'poster_hash')}


def save_version(payload, references_only=False):
    if not isinstance(payload, dict):
        raise HTTPException(422, '存檔資料格式不正確')
    try:
        campaign_id = str(uuid.UUID(payload.get('campaignId', '')))
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(422, '活動識別碼不正確')
    project = payload.get('project')
    confirmed = payload.get('confirmed', False) is True
    actor = payload.get('confirmedBy', '')
    if confirmed and (not isinstance(actor, str) or not 1 <= len(actor.strip()) <= 80 or not payload.get('poster')):
        raise HTTPException(422, '請填確認人並先生成海報')
    check_project(project, confirmed)
    assets = {}
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            if db.execute('SELECT 1 FROM deleted_campaigns WHERE campaign_id=?', (campaign_id,)).fetchone():
                raise HTTPException(410, '此活動已刪除，請新建項目；舊分頁不能重新儲存此活動')
            # Checked again inside the archive lock (with the normalised id) so a lock that lands
            # while this request was waiting still refuses the save.
            workflow_guard(campaign_id, enforce=False)
            referenced = set()
            def capture(value, poster=False):
                if isinstance(value,dict) and set(value)=={'assetHash'} and valid_hash(value['assetHash']):
                    digest=value['assetHash']
                    row=db.execute('SELECT a.mime,i.bytes,i.width,i.height FROM assets a LEFT JOIN asset_info i ON i.hash=a.hash WHERE a.hash=?',(digest,)).fetchone()
                    if not row:
                        raise HTTPException(409,{'code':'missing_assets','message':'部分圖片尚未上傳，請重新同步','hashes':[digest]})
                    if row['bytes'] is None:
                        raw=db.execute('SELECT data FROM assets WHERE hash=?',(digest,)).fetchone()[0]
                        with Image.open(io.BytesIO(raw)) as image:
                            width,height=image.size
                        db.execute('INSERT INTO asset_info VALUES(?,?,?,?)',(digest,len(raw),width,height))
                        row={'mime':row['mime'],'bytes':len(raw),'width':width,'height':height}
                    if row['bytes']>(POSTER_LIMIT if poster else 12*1024*1024):
                        raise HTTPException(413,'存檔圖片超出大小限制')
                    if poster and (row['mime']!='image/png' or (row['width'],row['height']) not in poster_sizes(project)):
                        wanted='、'.join(f'{w}×{h}' for w,h in sorted(poster_sizes(project)))
                        raise HTTPException(422,f"海報圖片尺寸 {row['width']}×{row['height']} 與版面不符（應為 {wanted}）；請重新生成海報預覽後再提交")
                    if not poster and row['width']*row['height']>IMAGE_PIXELS:
                        raise HTTPException(422,f"圖片 {row['width']}×{row['height']} 超過 {IMAGE_PIXELS//10_000} 萬像素，請縮小後再使用")
                else:
                    if references_only:raise HTTPException(422,'增量存檔只接受已上傳的圖片引用')
                    digest,mime,data=image_asset(value,poster=poster,expected_size=poster_sizes(project))
                    assets[digest]=(digest,mime,data)
                referenced.add(digest)
                return {'assetHash':digest}

            try:
                snapshot=json.loads(json.dumps(project,allow_nan=False))
            except ValueError as exc:
                raise HTTPException(422,'存檔資料含無效數值') from exc
            for asset in snapshot['products']:
                asset['imageUrl']=capture(asset.get('imageUrl'))
            for asset in snapshot.get('icons',[]):
                asset['imageUrl']=capture(asset.get('imageUrl'))
            backgrounds=snapshot.get('backgrounds',[])
            if not isinstance(backgrounds,list) or len(backgrounds)>20:
                raise HTTPException(422,'底圖索引不正確')
            for background in backgrounds:
                if not isinstance(background,dict):raise HTTPException(422,'底圖格式不正確')
                background['imageUrl']=capture(background.get('imageUrl'))
            for key in ('background','templateImage','retailHeader','retailLogo','retailBackground'):
                if snapshot.get(key):snapshot[key]=capture(snapshot[key])
            poster_hash=capture(payload['poster'],True)['assetHash'] if payload.get('poster') else None
            document=json.dumps(snapshot,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False)
            actor=actor.strip() if confirmed else None
            digest=hashlib.sha256(json.dumps([document,poster_hash,actor],ensure_ascii=False).encode()).hexdigest()
            existing=db.execute('SELECT * FROM versions WHERE campaign_id=? AND digest=?',(campaign_id,digest)).fetchone()
            for asset in assets.values():db.execute('INSERT OR IGNORE INTO assets VALUES(?,?,?)',asset)
            db.executemany('DELETE FROM pending_assets WHERE hash=?',[(h,) for h in referenced])
            if payload.get('latestOnly') is True:
                latest=db.execute('SELECT * FROM versions WHERE campaign_id=? ORDER BY sequence DESC LIMIT 1',(campaign_id,)).fetchone()
                if latest:
                    # Late autosaves must not roll back newer edits or a confirmation, and a save without
                    # a poster whose content is unchanged (e.g. merely reopening) must not drop the poster.
                    # 頁面帶上的基準就是伺服器最新版本：這次修改基於最新內容，不按修訂號當作過期
                    # （伺服器記錄的修訂號可能因內容未變的保存而大於海報內容裏的修訂號，重新開啟的頁面會拿到較小的號碼）。
                    base_ok = isinstance(payload.get('baseDigest'), str) and payload.get('baseDigest') == latest['digest']
                    stale = not base_ok and (project['revision'] < latest['revision'] or (
                        project['revision'] == latest['revision'] and latest['confirmed_by'] and not confirmed))
                    content_same = same_content(snapshot, json.loads(latest['snapshot']))
                    unchanged = latest['digest'] == digest or (not confirmed and content_same
                                                               and (not poster_hash or poster_hash == latest['poster_hash']))
                    # 多人編輯：頁面帶上它讀到／上次存到的版本（baseDigest）；伺服器上已有其他人保存的不同內容時拒絕，不可覆蓋。
                    base = payload.get('baseDigest')
                    # 沒有帶基準、同一修訂號而內容不同：無法判斷是否基於伺服器最新內容，拒絕（不可後寫覆蓋先寫）。
                    missing_base = not (isinstance(base, str) and base) and project['revision'] == latest['revision']
                    if (missing_base or isinstance(base, str) and base and latest['digest'] != base) and not unchanged and not stale:
                        raise HTTPException(409, {'code': 'conflict', 'message': f"此海報已被其他人修改並保存（版本 #{latest['sequence']}，"
                                                  f"{latest['created_at'][:16].replace('T', ' ')}）。你的修改未保存：請先記下修改，重新開啟任務載入最新內容後再修改。"})
                    preserve = stale or unchanged
                    # Uploads referenced only by a save that is not stored must still be cleaned up later.
                    retired=set(referenced) if preserve else set()
                    for old in db.execute('SELECT snapshot,poster_hash FROM versions WHERE campaign_id=?',(campaign_id,)):
                        retired.update(snapshot_hashes(json.loads(old['snapshot'])))
                        if old['poster_hash']:retired.add(old['poster_hash'])
                    db.execute('DELETE FROM versions WHERE campaign_id=? AND id<>?',(campaign_id,latest['id']))
                    if unchanged and not stale and project['revision'] > latest['revision'] and not latest['confirmed_by']:
                        # Content is the same, but the revision counter must still advance so later stale saves are refused.
                        # (A confirmed row keeps the confirmed revision: same-revision drafts are stale, newer edits are not.)
                        db.execute('UPDATE versions SET revision=? WHERE id=?', (project['revision'], latest['id']))
                    if not preserve and latest['digest'] != digest:
                        # 修訂號只向前：基於最新版本的修改即使頁面的號碼較小，亦記為較新的修訂。
                        revision = project['revision'] if project['revision'] > latest['revision'] else latest['revision'] + 1
                        db.execute('UPDATE versions SET revision=?,name=?,created_at=?,confirmed_by=?,digest=?,snapshot=?,poster_hash=? WHERE id=?',
                            (revision,project['campaign']['name'][:120],datetime.now(timezone.utc).isoformat(),actor,digest,document,poster_hash,latest['id']))
                    for remaining in db.execute('SELECT snapshot,poster_hash FROM versions'):
                        retired.difference_update(snapshot_hashes(json.loads(remaining['snapshot'])))
                        retired.discard(remaining['poster_hash'])
                    db.executemany('INSERT OR REPLACE INTO pending_assets VALUES(?,?)',[(h,time.time()) for h in retired])
                    return {**saved_summary(db.execute('SELECT * FROM versions WHERE id=?',(latest['id'],)).fetchone()),
                            'stored':not preserve,
                            # 'poster': only a newly generated preview of the same content (not an edit for the workflow)
                            'reason':'stale' if stale else 'unchanged' if unchanged else 'poster' if content_same else 'stored'}
            if existing:return {**saved_summary(existing),'stored':False,'reason':'unchanged'}
            seq = db.execute('SELECT COALESCE(MAX(sequence),0)+1 FROM (SELECT sequence FROM versions WHERE campaign_id=? UNION ALL SELECT sequence FROM deleted_versions WHERE campaign_id=?)', (campaign_id,campaign_id)).fetchone()[0]
            version_id = str(uuid.uuid4())
            db.execute('INSERT INTO versions VALUES(?,?,?,?,?,?,?,?,?,?)', (
                version_id, campaign_id, seq, project['revision'], project['campaign']['name'][:120],
                datetime.now(timezone.utc).isoformat(), actor, digest, document, poster_hash))
            return {**saved_summary(db.execute('SELECT * FROM versions WHERE id=?', (version_id,)).fetchone()),'stored':True,'reason':'stored'}
    finally:
        db.close()


async def archive_request(request: Request, incremental=False):
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > (MAX_METADATA if incremental else MAX_PAYLOAD):
            raise HTTPException(413, '增量存檔資料不可超過 2 MB' if incremental else '專案存檔不可超過 180 MB')
        body.extend(chunk)
    try:
        payload = json.loads(body, parse_constant=lambda value: (_ for _ in ()).throw(ValueError(value)))
    except (ValueError, UnicodeError):
        raise HTTPException(422, '存檔 JSON 不正確')
    if isinstance(payload, dict):
        try:
            campaign_id = str(uuid.UUID(payload.get('campaignId', '')))
        except (ValueError, TypeError, AttributeError):
            campaign_id = None   # save_version reports the invalid id
        previous = None
        if 'edit' not in request.state.user['permissions']:
            if not campaign_id:
                raise HTTPException(403, '只有市場部可以編輯海報')
            payload['confirmed'] = False   # 採購核對保存不會確認海報
        if campaign_id:
            await run_in_threadpool(workflow_guard, campaign_id)   # also applies due deadline locks first
            await run_in_threadpool(lock_guard, campaign_id, request.state.user)   # 編輯鎖：他人正在編輯時不可保存
            # 採購（沒有編輯權限）只可在核對期間保存文字、價錢及圖片的修改。
            previous = await run_in_threadpool(review_check, campaign_id, request.state.user, payload.get('project'))
        payload['confirmedBy'] = request.state.user['username']
        if isinstance(payload.get('project'), dict):
            payload['project']['savedBy'] = request.state.user['username']
            if payload.get('confirmed'):
                payload['project']['confirmedBy'] = request.state.user['username']
    elif 'edit' not in request.state.user['permissions']:
        raise HTTPException(403, '只有市場部可以編輯海報')
    saved = await run_in_threadpool(save_version, payload, references_only=incremental)
    try:
        from .workflow import after_version_saved, log_review_changes
    except ImportError:
        from workflow import after_version_saved, log_review_changes
    if saved.get('stored', True) and saved.get('reason') != 'poster':
        await run_in_threadpool(log_review_changes, saved['campaign_id'], request.state.user, previous, payload['project'])
    # Keep the production workflow in step (start of editing, confirmation, edits after confirming).
    # A save that was not stored (stale or unchanged) must not confirm or reopen the workflow item.
    # A new preview of unchanged content is not an edit: it must not send a reviewed poster back to 製作中.
    await run_in_threadpool(after_version_saved, saved['campaign_id'], saved, request.state.user,
                            payload.get('confirmed') is True and saved.get('stored', True),
                            saved.get('stored', True) and saved.get('reason') != 'poster')
    return saved


@router.post('/api/archives')
async def archive(request: Request):
    return await archive_request(request)


@router.post('/api/archives/incremental')
async def incremental_archive(request: Request):
    return await archive_request(request, incremental=True)


@router.get('/api/archives')
def versions(campaign_id: str = '', offset: int = 0, latest_only: bool = False):
    if offset < 0:
        raise HTTPException(422, '頁碼不正確')
    db = connect()
    try:
        query = 'SELECT * FROM versions'
        args = []
        if campaign_id:
            query += ' WHERE campaign_id=?'
            args.append(campaign_id)
        if latest_only:
            query += (' AND ' if campaign_id else ' WHERE ') + 'sequence=(SELECT MAX(v.sequence) FROM versions v WHERE v.campaign_id=versions.campaign_id)'
        return [summary(row) for row in db.execute(query + ' ORDER BY created_at DESC LIMIT 50 OFFSET ?', [*args, offset])]
    finally:
        db.close()


@router.get('/api/archive-assets/{digest}')
def asset_download(digest: str):
    """Content-addressed image: the hash never changes meaning, so browsers may cache it for good."""
    if not valid_hash(digest):
        raise HTTPException(422, '圖片校驗碼不正確')
    db = connect()
    try:
        row = db.execute('SELECT mime,data FROM assets WHERE hash=?', (digest,)).fetchone()
    finally:
        db.close()
    if not row:
        raise HTTPException(404, '圖片不存在')
    return Response(row['data'], media_type=row['mime'], headers={'Cache-Control': 'private, max-age=31536000, immutable'})


@router.get('/api/archives/{version_id}/project')
def project_version(version_id: str, refs: bool = False):
    db = connect()
    try:
        row = db.execute('SELECT * FROM versions WHERE id=?', (version_id,)).fetchone()
        if not row:
            raise HTTPException(404, '找不到活動版本')
        project = json.loads(row['snapshot'])
        # 核對指紋以原存檔為準，展開圖片後不再計算。
        version = {**summary(row), 'contentDigest': content_fingerprint(project)}
        if refs:
            # 圖片只回傳校驗碼，由瀏覽器經 /api/archive-assets 分別下載及快取。
            return {'version': version, 'project': project}

        def expand(value):
            asset = db.execute('SELECT mime,data FROM assets WHERE hash=?', (value['assetHash'],)).fetchone()
            return 'data:' + asset['mime'] + ';base64,' + base64.b64encode(asset['data']).decode()
        for asset in project['products']:
            asset['imageUrl'] = expand(asset['imageUrl'])
        for asset in project.get('icons', []):
            asset['imageUrl'] = expand(asset['imageUrl'])
        for background in project.get('backgrounds', []):
            background['imageUrl'] = expand(background['imageUrl'])
        for key in ('background', 'templateImage','retailHeader','retailLogo','retailBackground'):
            if project.get(key):
                project[key] = expand(project[key])
        return {'version': version, 'project': project}
    finally:
        db.close()


@router.get('/api/archives/{version_id}/poster')
def poster_version(version_id: str):
    db = connect()
    try:
        row = db.execute('SELECT a.data FROM versions v JOIN assets a ON v.poster_hash=a.hash WHERE v.id=?', (version_id,)).fetchone()
        if not row:
            raise HTTPException(404, '此版本未存海報圖片')
        return Response(row['data'], media_type='image/png', headers={'Cache-Control': 'no-store'})
    finally:
        db.close()


def snapshot_hashes(value):
    if isinstance(value, dict):
        result = {value['assetHash']} if valid_hash(value.get('assetHash')) else set()
        for item in value.values(): result.update(snapshot_hashes(item))
        return result
    if isinstance(value, list):
        result = set()
        for item in value: result.update(snapshot_hashes(item))
        return result
    return set()


def delete_campaign_versions(campaign_id, username, missing_ok=False):
    """刪除一個活動的全部存檔版本並記錄為已刪除；不再被引用的圖片進入延後清理。返回刪除的版本數。"""
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            rows = db.execute('SELECT snapshot,poster_hash FROM versions WHERE campaign_id=?', (campaign_id,)).fetchall()
            if not rows:
                if missing_ok or db.execute('SELECT 1 FROM deleted_campaigns WHERE campaign_id=?', (campaign_id,)).fetchone():
                    return 0
                raise HTTPException(404, '找不到活動')
            candidates = set()
            for row in rows:
                candidates.update(snapshot_hashes(json.loads(row['snapshot'])))
                if row['poster_hash']: candidates.add(row['poster_hash'])
            db.execute('INSERT OR REPLACE INTO deleted_campaigns VALUES(?,?,?)', (campaign_id, datetime.now(timezone.utc).isoformat(), username))
            db.execute('DELETE FROM versions WHERE campaign_id=?', (campaign_id,))
            # Retain all images referenced by other campaigns. Released images
            # enter the existing grace-period cleanup, protecting active uploads.
            for row in db.execute('SELECT snapshot,poster_hash FROM versions'):
                candidates.difference_update(snapshot_hashes(json.loads(row['snapshot'])))
                candidates.discard(row['poster_hash'])
            for digest in candidates:
                db.execute('INSERT OR REPLACE INTO pending_assets VALUES(?,?)', (digest, time.time()))
            return len(rows)
    finally:
        db.close()


@router.delete('/api/campaigns/{campaign_id}')
def delete_campaign(campaign_id: str, request: Request):
    try:
        campaign_id = str(uuid.UUID(campaign_id))
    except ValueError:
        raise HTTPException(422, '活動識別碼不正確')
    result = {'campaign_id': campaign_id, 'deleted_versions': delete_campaign_versions(campaign_id, request.state.user['username'])}
    try:
        from .workflow import campaign_deleted
    except ImportError:
        from workflow import campaign_deleted
    campaign_deleted(campaign_id, request.state.user)
    return result


@router.get('/api/archives/{version_id}')
def version_details(version_id: str):
    db = connect()
    try:
        row = db.execute('SELECT * FROM versions WHERE id=?', (version_id,)).fetchone()
        if not row:
            raise HTTPException(404, '找不到活動版本')
        snapshot = json.loads(row['snapshot'])
        return {'version':summary(row), 'project':{'campaign':snapshot['campaign'], 'savedBy':snapshot.get('savedBy')}}
    finally:
        db.close()


@router.delete('/api/archives/{version_id}')
def delete_version(version_id: str, request: Request):
    try:
        version_id = str(uuid.UUID(version_id))
    except ValueError:
        raise HTTPException(422, '版本識別碼不正確')
    db = connect()
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM versions WHERE id=?', (version_id,)).fetchone()
            if not row:
                if db.execute('SELECT 1 FROM deleted_versions WHERE id=?', (version_id,)).fetchone():
                    return {'id':version_id, 'deleted_versions':0}
                raise HTTPException(404, '找不到活動版本')
            candidates = snapshot_hashes(json.loads(row['snapshot']))
            if row['poster_hash']:
                candidates.add(row['poster_hash'])
            # A locked (待最終審批／已批核) poster's versions are part of the approval record.
            workflow_guard(row['campaign_id'], enforce=False)
            db.execute('INSERT INTO deleted_versions VALUES(?,?,?,?,?)', (version_id,row['campaign_id'],row['sequence'],datetime.now(timezone.utc).isoformat(),request.state.user['username']))
            db.execute('DELETE FROM versions WHERE id=?', (version_id,))
            for remaining in db.execute('SELECT snapshot,poster_hash FROM versions'):
                candidates.difference_update(snapshot_hashes(json.loads(remaining['snapshot'])))
                candidates.discard(remaining['poster_hash'])
            for digest in candidates:
                db.execute('INSERT OR REPLACE INTO pending_assets VALUES(?,?)', (digest,time.time()))
            return {'id':version_id, 'campaign_id':row['campaign_id'], 'deleted_versions':1}
    finally:
        db.close()
