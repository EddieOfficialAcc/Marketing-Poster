"""Read activity worksheets; never evaluate formulas or guess product identity."""
import csv
import io
import re
import zipfile
from datetime import datetime, date
from decimal import Decimal, InvalidOperation
from fastapi import HTTPException
from openpyxl import load_workbook
from openpyxl.cell.cell import MergedCell, ILLEGAL_CHARACTERS_RE

ALIASES = {
    "price2": "price2", "第二件售價": "price2", "第二件售价": "price2",
    "originalPrice2": "originalPrice2", "第二件原價": "originalPrice2", "第二件原价": "originalPrice2",
    "code3": "code3", "商品編號3": "code3", "商品编号3": "code3", "code4": "code4", "商品編號4": "code4", "商品编号4": "code4", "code2": "code2", "Code2": "code2", "商品編號2": "code2", "商品编号2": "code2",
    "code": "sku", "Code": "sku", "CODE": "sku",
    "productid": "productid", "ProductID": "productid", "ProductId": "productid", "product_id": "productid", "Item_ID": "productid", "商品ID": "productid",
    # 同一格第二至第四件（code2–code4）各自的圖片庫 Item_ID（A3 已核對活動表寫入，核對每件商品的圖）
    "Item_ID2": "productid2", "Item_ID3": "productid3", "Item_ID4": "productid4",
    "原價": "originalPrice", "原价": "originalPrice", "原價上限": "originalPriceMax", "原价上限": "originalPriceMax",
    "原價刪除線": "originalStrike", "原价删除线": "originalStrike", "平均價取整": "averageRounding", "平均价取整": "averageRounding",
    "促銷角標": "badge", "促销角标": "badge",
    "擺法": "pictureLayout", "摆法": "pictureLayout", "圖片擺法": "pictureLayout", "图片摆法": "pictureLayout", "pictureLayout": "pictureLayout",

    "活动名称": "campaign", "活動名稱": "campaign",
    "商品名称": "name", "商品名稱": "name",
    "品牌": "brand",
    "每行商品數": "layoutRows", "每行商品数": "layoutRows", "每行數量": "layoutRows", "每行数量": "layoutRows", "每行件數": "layoutRows", "排列": "layoutRows", "Row Layout": "layoutRows",
    "品類": "category", "品类": "category", "ItemCategory": "category",
    "產地": "origin", "产地": "origin", "原產地": "origin", "原产地": "origin", "產地國旗": "origin", "Origin": "origin", "origin": "origin", "Country of Origin": "origin",
    "商品编号": "sku", "商品編號": "sku", "SKU": "sku", "条码": "sku", "條碼": "sku",
    "规格": "spec", "規格": "spec", "包装规格": "spec", "包裝規格": "spec",
    "优惠总价": "price", "優惠總價": "price", "活动价": "price", "活動價": "price",
    "优惠件数": "quantity", "優惠件數": "quantity",
    "开始日期": "start", "開始日期": "start", "结束日期": "end", "結束日期": "end",
    "适用门店": "stores", "適用門店": "stores",
}
REQUIRED = {"campaign", "name", "price", "quantity", "start", "end", "stores"}
# 選填「擺法」：同一格多張商品圖的排法；留空或「自動」按商品形狀自動選擇。
PICTURE_LAYOUTS = {"自動": "", "自动": "", "auto": "",
                   "並排": "side", "并排": "side", "side": "side",
                   "斜向錯疊": "diagonal", "斜向错叠": "diagonal", "錯疊": "diagonal", "错叠": "diagonal", "diagonal": "diagonal",
                   "上下錯開": "stack", "上下错开": "stack", "上下排": "stack", "stack": "stack",
                   "瓶配禮盒": "giftbox", "瓶配礼盒": "giftbox", "giftbox": "giftbox",
                   "階梯": "staircase", "阶梯": "staircase", "staircase": "staircase",
                   "金字塔": "pyramid", "pyramid": "pyramid", "層疊": "cascade", "层叠": "cascade", "cascade": "cascade"}
# 欄位的標準表頭（檢查結果顯示、補欄時寫入的表頭）。
FIELD_HEADERS = {"campaign": "活動名稱", "brand": "品牌", "name": "商品名稱", "sku": "商品編號", "productid": "Item_ID", "productid2": "Item_ID2", "productid3": "Item_ID3", "productid4": "Item_ID4", "spec": "規格",
                 "price": "優惠總價", "quantity": "優惠件數", "originalPrice": "原價", "originalPriceMax": "原價上限",
                 "start": "開始日期", "end": "結束日期", "stores": "適用門店",
                 "code2": "商品編號2", "code3": "商品編號3", "code4": "商品編號4", "price2": "第二件售價", "originalPrice2": "第二件原價",
                 "averageRounding": "平均價取整", "originalStrike": "原價刪除線", "badge": "促銷角標", "pictureLayout": "擺法", "origin": "產地", "layoutRows": "每行商品數", "category": "品類"}
# 整張海報共用的欄位：只須在第一行商品填寫，下面留空的行沿用第一個填寫的值。
SHARED_FIELDS = ("campaign", "start", "end", "stores", "layoutRows")
# 酒類及油類須標示產地國旗（與 src/poster-themes.js、src/origin-flag.js 的判斷一致）。
ORIGIN_NEEDED = re.compile(r"酒|啤|whisk|wine|beer|sake|soju|vodka|gin\b|rum\b|brandy|cognac|champagne|lager|cider|highball|chuhai|サワー"
                           r"|(橄欖|欖|芥花籽?|粟米|葵花籽?|花生|菜籽|椰子|牛油果|芝麻|麻|食用|植物|玄米|米糠|葡萄籽|亞麻籽|茶籽|調和|山茶)油"
                           r"|\b(olive|canola|sunflower|vegetable|cooking|sesame|avocado|coconut|peanut|rice bran|grapeseed)\s+oil\b", re.I)
LAYOUT_NAMES = {"side": "並排", "diagonal": "斜向錯疊", "stack": "上下錯開", "giftbox": "瓶配禮盒", "staircase": "階梯",
                "pyramid": "金字塔", "cascade": "層疊"}


class FieldError(ValueError):
    """Row error tied to one column, so the sheet check can point at the cell to correct."""
    def __init__(self, field, message):
        super().__init__(message)
        self.field = field


def price_digits(value):
    # Python 的 \d 接受全形數字，前端金額格式只接受 ASCII。貨號等文字保持原樣。
    return re.sub(r"\d", lambda m: str(int(m.group())), text(value))


def text(value):
    return "" if value is None else str(value).strip()


def cell_text(value):
    """Cell as the purchaser sees it: dates as YYYY-MM-DD, whole numbers without .0."""
    if isinstance(value, (date, datetime)):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return text(value)


def day(value):
    if isinstance(value, (date, datetime)):
        return value.strftime("%Y-%m-%d")
    try:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text(value)):
            raise ValueError()
        return datetime.strptime(text(value), "%Y-%m-%d").strftime("%Y-%m-%d")
    except ValueError as exc:
        raise ValueError("日期須為有效的 YYYY-MM-DD 格式，例如 2026-11-01") from exc


def parse_rows(rows, row_numbers=None, max_rows=12, picture_ids=False):
    """picture_ids：核對用（系統寫的 A3 已核對活動表）：沒有貨號的格可用 Item_ID–Item_ID4 記下每張圖的圖片庫編號。"""
    if not rows:
        raise HTTPException(422, "表格沒有資料")
    headers = [ALIASES.get(text(v), text(v)) for v in rows[0]]
    present = [h for h in headers if h in set(ALIASES.values())]
    if len(set(present)) != len(present):
        raise HTTPException(422, "存在重複欄位，請保留唯一的商品編號、名稱及價格欄")
    missing = REQUIRED - set(headers)
    if "productid" in headers or "sku" in headers:
        missing.discard("name")
    if missing:
        raise HTTPException(422, "缺少欄位：" + "、".join(sorted(missing)))
    records, errors, notices, campaigns, issues, cells = [], [], [], set(), [], []
    shared = {}
    for index, row in enumerate(rows[1:], 1):
        row_number = row_numbers[index] if row_numbers else index + 1
        if not any(text(v) for v in row):
            continue
        if len(records) >= max_rows:
            raise HTTPException(422, f"目前單張海報最多匯入 {max_rows} 件商品，請拆分活動表；系統不會截斷或丟棄其餘商品")
        raw = dict(zip(headers, row))
        cells.append({"row": row_number, "values": {k: cell_text(v) for k, v in raw.items() if k in FIELD_HEADERS}})
        inherited = set()
        for key in SHARED_FIELDS:
            if text(raw.get(key)):
                shared.setdefault(key, raw[key])
            elif key in shared:
                raw[key] = shared[key]
                inherited.add(key)
        if any(isinstance(v, str) and v.startswith("=") for v in row):
            errors.append(f"第 {row_number} 行包含公式，請貼上數值後匯入")
            issues.append({"row": row_number, "field": None, "level": "error", "message": "包含公式，請貼上數值"})
            continue
        try:
            record = {k: text(raw.get(k)) for k in ("campaign", "name", "spec", "stores")}
            # 選填「品牌」：海報第一行；留空時由商品名稱自動拆出。
            if text(raw.get("brand")):
                if len(text(raw.get("brand"))) > 60:                 # 與編輯器及備份讀取相同上限
                    raise FieldError("brand", "品牌最多 60 字")
                record["brand"] = text(raw.get("brand"))
            # 選填「產地」：國家名或代碼，海報上顯示對應國旗（酒類及油類須填）。
            # 超過 40 字報錯，不靜默截斷（產地進入交付資料，品類決定由哪位買手核對）。
            for key, label in (("origin", "產地"), ("category", "品類")):
                if len(text(raw.get(key))) > 40:
                    raise FieldError(key, f"{label}最多 40 字")
            if text(raw.get("origin")):
                record["origin"] = text(raw.get("origin"))
            # 選填「品類」（改價表 ItemInfo 的 ItemCategory）：採購核對時由負責該品類的買手簽名。
            if text(raw.get("category")):
                record["category"] = text(raw.get("category"))
            productid = text(raw.get("productid"))
            for key in ("productid", "productid2", "productid3", "productid4"):
                if not text(raw.get(key)):
                    continue
                try:
                    value = Decimal(text(raw.get(key)))
                except InvalidOperation:
                    value = Decimal("NaN")
                if not value.is_finite() or value != value.to_integral_value() or not 1 <= value <= 2147483647:
                    raise FieldError(key, f"{FIELD_HEADERS[key]} 必須為正整數 Item_ID")
                record[key] = str(int(value))
            if not record["name"] and not productid and not text(raw.get("sku")):
                raise FieldError("name", "請填寫商品名稱或 code")
            for key, label in (("campaign", "活動名稱"), ("stores", "適用門店")):
                if not record[key]:
                    raise FieldError(key, f"{label}不可空白")
            for key, value in record.items():
                if len(value) > 100:
                    raise FieldError(key, "文字欄位不可超過 100 字")
            sku = raw.get("sku")
            if sku is not None and not isinstance(sku, str):
                raise FieldError("sku", "商品編號／條碼必須設為文字格式，避免前導零遺失")
            record["sku"] = text(sku)
            if len(record["sku"].encode("utf-16-le")) > 400:  # JS 字串長度上限 200
                raise FieldError("sku", "商品編號／條碼不可超過 200 字")
            if record["sku"] and any(text(h) in {"code", "Code", "CODE", "商品编号", "商品編號", "SKU"} for h in rows[0]):
                record["code"] = record["sku"]
            for number in (2, 3, 4):
                key = f"code{number}"
                value = raw.get(key)
                if text(value):
                    if not isinstance(value, str) or len(value.strip()) > 80:
                        raise FieldError(key, f"{key} 請填文字商品編號，最多 80 字")
                    if not record.get("code"):
                        raise FieldError("sku", f"填寫 {key} 時，第一件商品也須填 code")
                    record[key] = value.strip()
            # 第二至第四件的 Item_ID 只用於該件商品（code2–code4）：有貨號的行沒有對應 code2–code4 時無法按此 ID 匯入該件的圖。
            # 沒有貨號的行（例如系統寫的 A3 已核對活動表）：Item_ID–Item_ID4 記下同一格每張圖的圖片庫編號，用於核對；
            # 匯入只按 Item_ID 配第一張圖，其餘提醒採購自行選圖（不阻擋提交，系統產生的表可原樣再用）。
            for number in (2, 3, 4):
                if not record.get(f"productid{number}") or record.get(f"code{number}"):
                    continue
                if record["sku"]:
                    raise FieldError(f"code{number}", f"填寫 Item_ID{number} 時，須同時填寫商品編號{number}（code{number}）")
                if not picture_ids:
                    issues.append({"row": row_number, "field": f"productid{number}", "level": "warning",
                                   "message": f"沒有貨號的行：Item_ID{number} 只用於核對同一格的圖片；匯入時按 Item_ID 配第一張圖，同一格其餘圖片請匯入後在編輯器加入"})
            if (record.get('code3') or record.get('code4')) and text(raw.get('price2')):
                raise FieldError('price2', '三至四件商品請使用共用優惠；獨立售價只支援兩件')
            price_text = price_digits(raw.get("price"))
            if not re.fullmatch(r"\d{1,7}(\.\d{1,2})?", price_text) or Decimal(price_text) <= 0:
                raise FieldError("price", "優惠總價需大於零且最多兩位小數，不接受貨幣符號或平均價推算")
            record["price"] = price_text
            try:
                quantity = Decimal(text(raw.get("quantity")))
            except InvalidOperation:
                quantity = Decimal("NaN")
            if not quantity.is_finite() or quantity != quantity.to_integral_value() or not 1 <= quantity <= 99:
                raise FieldError("quantity", "優惠件數需為 1–99 的整數")
            record["quantity"] = int(quantity)
            for key in ("price2", "originalPrice2"):
                value = price_digits(raw.get(key))
                if value:
                    if not re.fullmatch(r"\d{1,7}(\.\d{1,2})?", value) or Decimal(value) <= 0:
                        raise FieldError(key, "第二件售價／原價須為正數，最多兩位小數")
                    record[key] = value
            if record.get("price2") and (not record.get("code2") or record["quantity"] != 1):
                raise FieldError("price2", "第二件獨立售價須填 code2，優惠件數填 1（兩件各自售價，不是組合優惠）")
            if record.get("originalPrice2") and not record.get("price2"):
                raise FieldError("originalPrice2", "第二件原價須配合第二件獨立售價")
            for key in ("originalPrice", "originalPriceMax"):
                value = price_digits(raw.get(key))
                if value and (not re.fullmatch(r"\d{1,7}(\.\d{1,2})?", value) or Decimal(value)<=0):
                    raise FieldError(key, "原價須為正數且最多兩位小數")
                if value:record[key]=value
            # 與編輯器及存檔相同：第二件原價須同時有第一件原價。
            if record.get("originalPrice2") and not record.get("originalPrice"):
                raise FieldError("originalPrice", "填寫第二件原價時，第一件原價亦須填寫")
            if record.get("originalPriceMax") and (not record.get("originalPrice") or Decimal(record["originalPriceMax"])<Decimal(record["originalPrice"])):
                raise FieldError("originalPriceMax", "原價區間上限不可小於下限")
            rounding=text(raw.get("averageRounding"))
            if rounding:
                choices={"整元":"integer","一位小數":"tenth","一位小数":"tenth","兩位小數":"cent","两位小数":"cent","integer":"integer","tenth":"tenth","cent":"cent"}
                if rounding not in choices:raise FieldError("averageRounding", "平均價取整須為整元、一位小數或兩位小數")
                record["averageRounding"]=choices[rounding]
            strike=text(raw.get("originalStrike")).lower()
            if strike:
                if strike not in ("是","否","true","false","1","0"):raise FieldError("originalStrike", "原價刪除線須填是或否")
                record["originalStrike"]=strike in ("是","true","1")
            badge=text(raw.get("badge"))
            if badge:
                badge={"热卖":"熱賣","精选":"精選"}.get(badge,badge)   # 簡體寫法歸一為海報用的繁體
                if badge not in ("新","熱賣","精選"):raise FieldError("badge", "促銷角標須填新、熱賣或精選")
                record["badge"]=badge
            layout=text(raw.get("pictureLayout"))
            if layout:
                if layout not in PICTURE_LAYOUTS:
                    raise FieldError("pictureLayout", "擺法須填自動、並排、斜向錯疊、上下錯開、瓶配禮盒、階梯、金字塔或層疊（可留空）")
                mode=PICTURE_LAYOUTS[layout]
                count=1+sum(bool(record.get(k)) for k in ("code2","code3","code4"))
                fits=not mode or (count>=2 and (mode=="side" or (mode in ("staircase","cascade") and count>=3) or (mode=="pyramid" and count==3)
                                                 or (mode in ("diagonal","stack","giftbox") and count==2)))
                if fits:
                    if mode:record["pictureLayout"]=mode
                else:
                    need="兩件以上" if count<2 else "三件或四件" if mode in ("staircase","cascade") else "剛好三件" if mode=="pyramid" else "剛好兩件"
                    notices.append(f"第 {row_number} 行：擺法「{LAYOUT_NAMES[mode]}」需要同一格有{need}商品圖片，已改為按形狀自動擺放")

            # 選填「每行商品數」：整張海報的分行，例如 3、3、4（只填第一行）；每行 1–6 件，最多 5 行。
            layout_rows = text(raw.get("layoutRows"))
            if layout_rows:
                parts = re.split(r"\s*[,，、/／]\s*", layout_rows)
                if not 1 <= len(parts) <= 5 or not all(re.fullmatch(r"[1-6]", p) for p in parts):
                    raise FieldError("layoutRows", "每行商品數請填 1–6 的數字，以「、」或逗號分隔，最多 5 行，例如 3、3、4")
                record["layoutRows"] = [int(p) for p in parts]
            for key in ("start", "end"):
                try:
                    record[key] = day(raw.get(key))
                except ValueError as exc:
                    raise FieldError(key, str(exc)) from exc
            if record["start"] > record["end"]:
                raise FieldError("end", "結束日期早於開始日期")
            record["row"] = row_number
            campaigns.add(tuple(record[k] for k in ("campaign", "start", "end", "stores")) + (tuple(record.get("layoutRows", ())),))
            records.append(record)
        except (ValueError, InvalidOperation) as exc:
            if getattr(exc, "field", None) in inherited:
                continue  # 沿用的值有錯，只在原本填寫的那一行報一次
            errors.append(f"第 {row_number} 行：{exc}")
            issues.append({"row": row_number, "field": getattr(exc, "field", None), "level": "error", "message": str(exc) or "資料格式不正確"})
    if len(campaigns) > 1:
        errors.append("同一張海報的活動名稱、日期及門店必須一致；請拆分不同活動或門店版本")
    if not records and not errors:
        errors.append("表格沒有商品資料")
    layout = records[0].get("layoutRows") if records else None
    if layout and sum(layout) < len(records):
        errors.append(f"每行商品數合共 {sum(layout)} 格，少於 {len(records)} 件商品；請增加每行數量或拆分海報")
    ignored = [h for h in headers if h and h not in set(ALIASES.values())]
    conditional = [h for h in ignored if any(word in h for word in ("会员", "會員", "积分", "積分", "折扣", "限购", "限購", "换购", "換購", "条件", "條件", "促销类型", "促銷類型"))]
    if conditional:
        errors.append("表格包含尚未支援的促銷條件：" + "、".join(conditional) + "；不能忽略這些條件生成一般價格海報")
    # columns：活動表有哪些欄（留空的欄亦算）；比對海報時「有此欄而留空」＝海報亦不應有此項。
    return {"rows": records, "columns": sorted(set(present)), "errors": errors, "warnings": (["尚不支援的欄位（不會套用）：" + "、".join(ignored)] if ignored else []) + notices,
            "issues": issues, "cells": cells}



def content_rows(iterator, limit=200):
    """Ignore styling-only cells while preserving original worksheet row numbers."""
    rows, numbers = [], []
    for number, values in enumerate(iterator, 1):
        if number > 10000:
            raise HTTPException(422, "表格超出 10,000 行掃描上限，請移除過多空白行或格式")
        row = list(values)
        while row and not text(row[-1]):
            row.pop()
        if not row:
            continue
        if len(rows) >= limit or len(row) > 40:
            raise HTTPException(422, f"表格有效內容超出 {limit} 行或 40 欄的讀取上限")
        rows.append(row)
        numbers.append(number)
    return rows, numbers


def csv_rows(data):
    try:
        yield from csv.reader(io.StringIO(data.decode("utf-8-sig"), newline=""))
    except UnicodeDecodeError as exc:
        raise HTTPException(422, "CSV 請使用 UTF-8 編碼") from exc
    except csv.Error as exc:
        raise HTTPException(422, "CSV 格式不正確或單一欄位過長，請檢查後重新上傳") from exc


def parse_campaign(data, kind, max_rows=12, picture_ids=False):
    if not data:
        raise HTTPException(422, "活動表不可為空")
    # 讀取上限須容得下表頭及 max_rows 件商品（改價表預檢時一個推廣類別可超過 200 格，由市場部分配時拆開）。
    limit = max(200, max_rows + 1)
    if len(data) > 5 * 1024 * 1024:
        raise HTTPException(413, "活動表不可超過 5 MB")
    if kind == "csv":
        rows, numbers = content_rows(csv_rows(data), limit)
        return parse_rows(rows, numbers, max_rows, picture_ids)
    if kind != "xlsx":
        raise HTTPException(415, "支援 .xlsx 或 UTF-8 .csv；舊版 .xls 請先另存為 .xlsx")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sum(info.file_size for info in archive.infolist()) > 40 * 1024 * 1024:
                raise HTTPException(413, "Excel 解壓後內容過大")
        workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
        try:
            sheets = [s for s in workbook if s.sheet_state == "visible"]
            sheet = next((s for s in sheets if s.title in {"活动商品", "活動商品"}), None)
            if sheet is None:
                if len(sheets) != 1:
                    raise HTTPException(422, "請將要匯入的工作表命名為「活動商品」，避免讀取錯誤工作表")
                sheet = sheets[0]
            # Exporters may omit or under-report dimensions. Read actual XML rows,
            # bounded to one row beyond the limit; never trust the cached range.
            sheet.reset_dimensions()
            rows, numbers = content_rows(sheet.iter_rows(values_only=True), limit)
            return parse_rows(rows, numbers, max_rows, picture_ids)
        finally:
            workbook.close()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(422, "Excel 讀取失敗，請確認檔案完整且未加密") from exc


def check_campaign(data, kind, max_rows=30, today=None):
    """Sheet check before 採購 submits: every error and likely omission, tied to a row and column where possible.

    Errors block submission (same rules as the import). Warnings are omissions or values worth a second look;
    採購 may submit after confirming them.
    """
    try:
        result = parse_campaign(data, kind, max_rows)
    except HTTPException as exc:
        return {"ok": False, "issues": [{"row": None, "field": None, "level": "error", "message": exc.detail}], "cells": [], "summary": None}
    issues = list(result["issues"])
    issues += [{"row": None, "field": None, "level": "error", "message": e} for e in result["errors"] if not e.startswith("第 ")]
    issues += [{"row": None, "field": None, "level": "warning", "message": w} for w in result["warnings"]]
    today = (today or date.today()).strftime("%Y-%m-%d")
    seen = {}

    def warn(field, message, row):
        issues.append({"row": row, "field": field, "level": "warning", "message": message})
    for r in result["rows"]:
        if not r.get("spec"):
            warn("spec", "未填規格，海報不會顯示容量／重量", r["row"])
        if not r.get("originalPrice"):
            warn("originalPrice", "未填原價，海報不會顯示劃線原價", r["row"])
        else:
            # 兩件各自售價：兩件按同一規則核價（各自的原價須高於各自售價），並指出是哪一件。
            first = f"第一件（{r.get('code') or r.get('sku')}）" if r.get("price2") else ""
            unit = Decimal(r["price"]) / r["quantity"]
            if Decimal(r["originalPrice"]) <= unit:
                warn("originalPrice", f"{first}原價 ${r['originalPrice']} 不高於{'第一件售價' if first else '每件優惠價'} ${unit.quantize(Decimal('0.01'))}，請確認", r["row"])
            if r.get("price2") and r.get("originalPrice2") and Decimal(r["originalPrice2"]) <= Decimal(r["price2"]):
                warn("originalPrice2", f"第二件（{r['code2']}）原價 ${r['originalPrice2']} 不高於第二件售價 ${Decimal(r['price2']).quantize(Decimal('0.01'))}，請確認", r["row"])
        if not r.get("origin") and ORIGIN_NEEDED.search(f"{r.get('name', '')} {r.get('spec', '')}"):
            warn("origin", "酒類／油類商品未填產地，海報須標示產地國旗", r["row"])
        if not r.get("sku") and not r.get("productid"):
            warn("sku", "未填商品編號，市場部須人手配對商品圖片", r["row"])
        if not r.get("name"):
            warn("name", "未填商品名稱，會使用商品庫名稱", r["row"])
        elif len(r["name"]) > 30:
            warn("name", "商品名稱超過 30 字，海報上會壓窄或換行，建議精簡", r["row"])
        code = r.get("sku") or r.get("productid")
        if code:
            if code in seen:
                warn("sku", f"商品編號與第 {seen[code]} 行重複", r["row"])
            else:
                seen[code] = r["row"]
    # 結束日期整張表只有一個（下面各行沿用），已過只提醒一次，指向實際填寫的那一行。
    for end in sorted({r["end"] for r in result["rows"] if r["end"] < today}):
        first = next(r["row"] for r in result["rows"] if r["end"] == end)
        filled = next((c["row"] for c in result["cells"] if c["values"].get("end") == end), first)
        warn("end", f"結束日期 {end} 已過", filled)
    issues.sort(key=lambda i: (i["row"] is not None, i["row"] or 0, i["level"] != "error"))
    first = result["rows"][0] if result["rows"] else {}
    summary = {"name": first.get("campaign", ""), "start": first.get("start", ""), "end": first.get("end", ""),
               "stores": first.get("stores", ""), "count": len(result["rows"])} if first else None
    return {"ok": not any(i["level"] == "error" for i in issues), "issues": issues, "cells": result["cells"], "summary": summary}


def apply_edits(data, kind, edits):
    """Write 採購's corrections from the check into the sheet itself (values only; a missing column is appended)."""
    if not isinstance(edits, list) or not 1 <= len(edits) <= 500:
        raise HTTPException(422, "沒有要套用的修改")
    clean = []
    for e in edits:
        if not isinstance(e, dict) or not isinstance(e.get("field"), str) or e["field"] not in FIELD_HEADERS or not isinstance(e.get("row"), int) or not 1 < e["row"] <= 10000:
            raise HTTPException(422, "修改內容不正確")
        value = e.get("value")
        if not isinstance(value, str) or len(value) > 200 or value.strip().startswith("="):
            raise HTTPException(422, "修改內容須為文字，最多 200 字，不可為公式")
        if ILLEGAL_CHARACTERS_RE.search(value):
            raise HTTPException(422, "修改內容含有不支援的控制字元")
        clean.append((e["row"], e["field"], value.strip()))
    if kind == "csv":
        rows = list(csv_rows(data))
        header_at = next((i for i, r in enumerate(rows) if any(text(v) for v in r)), None)
        if header_at is None:
            raise HTTPException(422, "表格沒有資料")
        header = rows[header_at]
        for row, field, value in clean:
            col = next((i for i, h in enumerate(header) if ALIASES.get(text(h), text(h)) == field), None)
            if col is None:
                header.append(FIELD_HEADERS[field]); col = len(header) - 1
            if row - 1 <= header_at or row > len(rows) or not any(text(v) for v in rows[row - 1]):
                raise HTTPException(422, f"第 {row} 行不在活動表內")
            line = rows[row - 1]
            line.extend([""] * (col + 1 - len(line)))
            line[col] = value
        out = io.StringIO()
        csv.writer(out, lineterminator="\n").writerows(rows)
        return out.getvalue().encode("utf-8-sig")
    if kind != "xlsx":
        raise HTTPException(415, "支援 .xlsx 或 UTF-8 .csv")
    parse_campaign(data, kind, 10000)  # same size and sheet checks as the import, before loading it for editing
    try:
        workbook = load_workbook(io.BytesIO(data), keep_links=False)
    except Exception as exc:
        raise HTTPException(422, "Excel 讀取失敗，請確認檔案完整且未加密") from exc
    sheets = [s for s in workbook if s.sheet_state == "visible"]
    sheet = next((s for s in sheets if s.title in {"活动商品", "活動商品"}), None) or sheets[0]
    header_at = next((r for r in range(1, sheet.max_row + 1) if any(text(c.value) for c in sheet[r])), None)
    if header_at is None:
        raise HTTPException(422, "表格沒有資料")
    columns = {ALIASES.get(text(c.value), text(c.value)): c.column for c in sheet[header_at] if text(c.value)}
    for row, field, value in clean:
        if row <= header_at or row > sheet.max_row or not any(text(c.value) for c in sheet[row]):
            raise HTTPException(422, f"第 {row} 行不在活動表內")
        if field not in columns:
            col = max([c.column for c in sheet[header_at] if text(c.value)] or [0]) + 1
            sheet.cell(header_at, col, FIELD_HEADERS[field]); columns[field] = col
        cell = sheet.cell(row, columns[field])
        if isinstance(cell, MergedCell):
            raise HTTPException(422, f"第 {row} 行是合併儲存格，請在 Excel 取消合併後重新上傳")
        cell.value = value
        cell.number_format = "@"  # 文字格式：保留商品編號前導零，日期按 YYYY-MM-DD 讀取
    out = io.BytesIO()
    workbook.save(out)
    return out.getvalue()
