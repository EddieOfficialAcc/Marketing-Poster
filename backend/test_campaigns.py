from backend.test_support import authenticated_client, IsolatedAuthTest
import unittest
from unittest.mock import patch
from fastapi import HTTPException
from fastapi.testclient import TestClient
from backend.app import app
from backend.campaigns import parse_campaign, parse_rows

HEADERS = ["活動名稱", "商品名稱", "商品編號", "規格", "優惠總價", "優惠件數", "開始日期", "結束日期", "適用門店"]
ROW = ["會員活動", "秋田米", "00123", "1kg", "33", "2", "2026-11-01", "2026-11-30", "門店 A"]


class CampaignTests(IsolatedAuthTest):
    def setUp(self):
        super().setUp()
        lookup = patch('backend.product_library.lookup_items', return_value={'1': {'code':'00123','name':'秋田米','barcodes':[]}})
        photos = patch('backend.product_library.photo_index', return_value={})
        lookup.start(); photos.start()
        self.addCleanup(lookup.stop); self.addCleanup(photos.stop)

    def test_empty_import_returns_422(self):
        response = authenticated_client(app).post("/api/import-campaign?kind=xlsx", content=b"")
        self.assertEqual(response.status_code, 422)
        self.assertIn("不可為空", response.json()["detail"])

    def test_csv_preserves_leading_zero_sku_and_total_price(self):
        data = (",".join(HEADERS)+"\n"+",".join(ROW)).encode("utf-8-sig")
        result = parse_campaign(data, "csv")
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["rows"][0]["sku"], "00123")
        self.assertEqual(result["rows"][0]["price"], "33")

    def test_sku_fits_backup_and_decimal_digits_are_readable_by_editor(self):
        row = ROW.copy()
        row[2], row[4] = '０' * 200, '３３.５０'
        result = parse_rows([HEADERS + ['原價'], row + ['４０']])
        self.assertEqual(result['errors'], [])
        item = result['rows'][0]
        self.assertEqual((item['sku'], item['price'], item['originalPrice']), (row[2], '33.50', '40'))
        row[2] += '1'
        self.assertEqual(parse_rows([HEADERS, row])['issues'][0]['field'], 'sku')

    def test_formula_bad_money_and_numeric_sku_are_rejected(self):
        for index, value in [(4, "=1+2"), (4, "10.123"), (2, 123), (5, "1.5"), (6, "2026-02-30")]:
            row = ROW.copy(); row[index] = value
            self.assertTrue(parse_rows([HEADERS, row])["errors"])

    def test_shared_fields_only_need_the_first_row(self):
        later = ROW.copy(); later[0] = later[6] = later[7] = later[8] = ""
        result = parse_rows([HEADERS, ROW, later])
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["rows"][1]["start"], "2026-11-01")
        self.assertEqual(result["rows"][1]["stores"], "門店 A")

    def test_bad_shared_date_is_reported_once_on_its_own_row(self):
        first = ROW.copy(); first[6] = "2026-02-30"
        later = ROW.copy(); later[6] = ""
        result = parse_rows([HEADERS, first, later, later])
        self.assertEqual([i["row"] for i in result["issues"]], [2])

    def test_row_layout_and_origin_columns(self):
        headers = HEADERS + ["每行商品數", "產地"]
        first = ROW + ["1、2", "日本"]
        later = ROW + ["", ""]
        result = parse_rows([headers, first, later, later])
        self.assertEqual(result["errors"], [])
        self.assertEqual([r.get("layoutRows") for r in result["rows"]], [[1, 2]] * 3)
        self.assertEqual(result["rows"][0]["origin"], "日本")
        self.assertIn("少於 4 件", "".join(parse_rows([headers, first, later, later, later])["errors"]))
        self.assertEqual(parse_rows([headers, ROW + ["3,9", ""]])["issues"][0]["field"], "layoutRows")

    def test_different_store_campaigns_cannot_share_one_poster(self):
        row = ROW.copy(); row[-1] = "門店 B"
        self.assertTrue(parse_rows([HEADERS, ROW, row])["errors"])

    def test_unsupported_member_conditions_block_import(self):
        result = parse_rows([HEADERS+["所需積分"], ROW+["200"]])
        self.assertTrue(any("促銷條件" in error for error in result["errors"]))

    def test_overflow_does_not_silently_drop_products(self):
        with self.assertRaises(HTTPException):
            parse_rows([HEADERS]+[ROW]*13)

    def test_import_endpoint_and_invalid_xlsx(self):
        data = (",".join(HEADERS)+"\n"+",".join(ROW)).encode()
        result = authenticated_client(app).post("/api/import-campaign?kind=csv", content=data)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(len(result.json()["rows"]), 1)
        self.assertEqual(authenticated_client(app).post("/api/import-campaign?kind=xlsx", content=b"broken").status_code, 422)


    def test_missing_or_wrong_sheet_dimensions_use_actual_rows_and_columns(self):
        import io, re, zipfile
        from backend.campaign_template import template_bytes
        def rewrite(dimension, extra=''):
            output=io.BytesIO()
            with zipfile.ZipFile(io.BytesIO(template_bytes())) as source, zipfile.ZipFile(output,'w') as target:
                for entry in source.infolist():
                    content=source.read(entry.filename)
                    if entry.filename=='xl/worksheets/sheet1.xml':
                        content=re.sub(rb'<dimension[^>]*/>',dimension,content)
                        content=content.replace(b'</sheetData>',extra.encode()+b'</sheetData>')
                    target.writestr(entry,content)
            return output.getvalue()
        for dimension in [b'',b'<dimension ref="A1:A1"/>',b'<dimension ref="A1:XFD1048576"/>']:
            result=parse_campaign(rewrite(dimension),'xlsx')
            self.assertEqual(result['errors'],[])
            self.assertEqual(result['rows'][0]['sku'],'BD-101643')
        for extra in [''.join(f'<row r="{i}"><c r="A{i}" t="inlineStr"><is><t>overflow</t></is></c></row>' for i in range(20, 221)),
                      '<row r="14"><c r="AO14" t="inlineStr"><is><t>overflow</t></is></c></row>']:
            with self.assertRaises(HTTPException) as error:parse_campaign(rewrite(b'<dimension ref="A1:A1"/>',extra),'xlsx')
            self.assertIn('200 行或 40 欄',error.exception.detail)

    def test_formatting_only_cells_are_ignored_and_error_row_is_preserved(self):
        import io
        from openpyxl import Workbook
        from openpyxl.styles import PatternFill
        workbook = Workbook()
        sheet = workbook.active
        sheet.append(HEADERS)
        sheet.append(ROW)
        for coordinate in ["A300", "AX1", "AX2", "AX300"]:
            sheet[coordinate].fill = PatternFill("solid", fgColor="FF0000")
        output = io.BytesIO()
        workbook.save(output)
        response = authenticated_client(app).post("/api/import-campaign?kind=xlsx", content=output.getvalue())
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["errors"], [])
        self.assertEqual(len(response.json()["rows"]), 1)
        bad = ROW.copy()
        bad[6] = "bad-date"
        for column, value in enumerate(bad, 1):
            sheet.cell(350, column, value)
        output = io.BytesIO()
        workbook.save(output)
        result = parse_campaign(output.getvalue(), "xlsx")
        self.assertIn("第 350 行", result["errors"][0])

    def test_scan_limit_and_real_column_content_are_not_ignored(self):
        import io
        from openpyxl import Workbook
        from openpyxl.styles import PatternFill
        workbook = Workbook()
        sheet = workbook.active
        sheet.append(HEADERS)
        sheet.append(ROW)
        sheet["A10001"].fill = PatternFill("solid", fgColor="FF0000")
        output = io.BytesIO()
        workbook.save(output)
        with self.assertRaises(HTTPException) as error:
            parse_campaign(output.getvalue(), "xlsx")
        self.assertIn("10,000", error.exception.detail)
        del sheet["A10001"]
        sheet["AX2"] = 0
        output = io.BytesIO()
        workbook.save(output)
        with self.assertRaises(HTTPException) as error:
            parse_campaign(output.getvalue(), "xlsx")
        self.assertIn("40 欄", error.exception.detail)

    def test_invalid_dates_are_reported_in_chinese(self):
        row=ROW.copy();row[6]='2026/11/01'
        result=parse_rows([HEADERS,row])
        self.assertIn('日期須為有效的 YYYY-MM-DD',result['errors'][0])
        self.assertNotIn('time data',result['errors'][0])

class PictureLayoutColumnTests(unittest.TestCase):
    HEAD = HEADERS + ["code2", "擺法"]

    def parse(self, *rows):
        return parse_rows([self.HEAD, *[ROW + list(r) for r in rows]])

    def test_layout_names_map_to_modes_and_blank_means_automatic(self):
        result = self.parse(["B-2", "斜向錯疊"])
        self.assertEqual((result["errors"], result["rows"][0]["pictureLayout"]), ([], "diagonal"))
        for value, mode in (("并排", "side"), ("上下錯開", "stack"), ("瓶配礼盒", "giftbox")):
            self.assertEqual(self.parse(["B-2", value])["rows"][0]["pictureLayout"], mode)
        for value in ("", "自動"):
            self.assertNotIn("pictureLayout", self.parse(["B-2", value])["rows"][0])

    def test_unknown_layout_is_an_error_and_unsuitable_layout_falls_back_with_a_notice(self):
        self.assertIn("擺法須填", self.parse(["B-2", "亂排"])["errors"][0])
        single = self.parse(["", "斜向錯疊"])
        self.assertEqual(single["errors"], [])
        self.assertNotIn("pictureLayout", single["rows"][0])
        self.assertIn("已改為按形狀自動擺放", single["warnings"][0])
        self.assertIn("三件或四件", self.parse(["B-2", "階梯"])["warnings"][0])

class PyramidCascadeColumnTests(unittest.TestCase):
    def test_pyramid_needs_three_items_and_cascade_three_or_more(self):
        head = HEADERS + ["code2", "code3", "擺法"]
        three = parse_rows([head, ROW + ["B-2", "C-3", "金字塔"]])
        self.assertEqual((three["errors"], three["rows"][0]["pictureLayout"]), ([], "pyramid"))
        self.assertEqual(parse_rows([head, ROW + ["B-2", "C-3", "层叠"]])["rows"][0]["pictureLayout"], "cascade")
        two = parse_rows([head, ROW + ["B-2", "", "金字塔"]])
        self.assertNotIn("pictureLayout", two["rows"][0])
        self.assertIn("剛好三件", two["warnings"][0])


if __name__ == "__main__":
    unittest.main()


class ImportConsistencyTests(IsolatedAuthTest):
    """匯入通過的資料，編輯器及存檔也要接受。"""
    def setUp(self):
        super().setUp()
        lookup = patch('backend.product_library.lookup_items', return_value={})
        photos = patch('backend.product_library.photo_index', return_value={})
        lookup.start(); photos.start()
        self.addCleanup(lookup.stop); self.addCleanup(photos.stop)

    def sheet(self, **extra):
        head = HEADERS + list(extra)
        body = ROW[:4] + ['79', '1'] + ROW[6:] + list(extra.values())
        return (','.join(head) + '\n' + ','.join(body) + '\n').encode()

    def test_second_original_price_needs_the_first_and_brand_is_at_most_sixty(self):
        paired = {'code2': '00124', '第二件售價': '69', '第二件原價': '88'}
        refused = parse_campaign(self.sheet(**paired), 'csv')
        self.assertEqual([(i['field'], i['level']) for i in refused['issues']], [('originalPrice', 'error')])
        self.assertEqual(parse_campaign(self.sheet(**paired, 原價='98'), 'csv')['rows'][0]['originalPrice2'], '88')
        long_brand = parse_campaign(self.sheet(品牌='品' * 61), 'csv')
        self.assertEqual([(i['field'], i['message']) for i in long_brand['issues']], [('brand', '品牌最多 60 字')])
        self.assertEqual(parse_campaign(self.sheet(品牌='品' * 60), 'csv')['rows'][0]['brand'], '品' * 60)
