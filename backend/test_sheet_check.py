import base64
import io
from datetime import date
from unittest.mock import patch

from fastapi import HTTPException
from openpyxl import Workbook, load_workbook

from backend import auth
from backend.app import app
from backend.campaigns import check_campaign, apply_edits, parse_campaign
from backend.test_support import IsolatedAuthTest
from backend.test_workflow import login

HEAD = '活動名稱,商品名稱,商品編號,規格,優惠總價,優惠件數,原價,開始日期,結束日期,適用門店\n'
GOOD = '雙十一,商品A,00123,100克,20,1,25,2026-12-01,2026-12-07,全線分店\n'
TODAY = date(2026, 11, 30)


def sheet(*rows):
    return (HEAD + ''.join(rows)).encode('utf-8-sig')


def by_row(result):
    return {(i['row'], i['field'], i['level']) for i in result['issues']}


class SheetCheckTests(IsolatedAuthTest):
    def test_clean_sheet_passes_without_reminders(self):
        result = check_campaign(sheet(GOOD), 'csv', today=TODAY)
        self.assertTrue(result['ok'])
        self.assertEqual(result['issues'], [])
        self.assertEqual(result['summary']['count'], 1)

    def test_simplified_headers_and_badges_are_read_like_traditional_ones(self):
        data = ('活动名称,商品名称,商品编号,商品编号2,商品编号3,商品编号4,优惠总价,优惠件数,原价,促销角标,开始日期,结束日期,适用门店\n'
                '双十一,四件组合,001,002,003,004,20,1,25,热卖,2026-12-01,2026-12-07,全线分店\n').encode('utf-8-sig')
        result = check_campaign(data, 'csv', today=TODAY)
        self.assertTrue(result['ok'], result['issues'])
        self.assertFalse(any('尚不支援' in i['message'] for i in result['issues']))
        row, = parse_campaign(data, 'csv')['rows']
        self.assertEqual([row.get(k) for k in ('sku', 'code2', 'code3', 'code4', 'badge')], ['001', '002', '003', '004', '熱賣'])

    def test_both_separately_priced_items_are_checked_against_their_own_original_price(self):
        data = ('活動名稱,商品名稱,商品編號,商品編號2,規格,優惠總價,優惠件數,第二件售價,原價,第二件原價,開始日期,結束日期,適用門店\n'
                '雙十一,米／麵,R-1,N-2,1kg,10,1,20,30,12,2026-12-01,2026-12-07,全線分店\n').encode('utf-8-sig')
        result = check_campaign(data, 'csv', today=TODAY)
        warned = [i for i in result['issues'] if i['field'] == 'originalPrice2']
        self.assertEqual([(i['row'], i['level']) for i in warned], [(2, 'warning')])
        self.assertIn('第二件（N-2）原價 $12 不高於第二件售價 $20.00', warned[0]['message'])
        self.assertFalse(any(i['field'] == 'originalPrice' for i in result['issues']))      # 第一件 30 > 10 正常

    def test_csv_with_mac_line_endings_round_trips_and_large_cells_report_an_issue(self):
        data = sheet(GOOD).replace(b'\n', b'\r')
        self.assertTrue(check_campaign(data, 'csv', today=TODAY)['ok'])
        fixed = apply_edits(data, 'csv', [{'row': 2, 'field': 'sku', 'value': '00007'}])
        self.assertEqual(parse_campaign(fixed, 'csv')['rows'][0]['sku'], '00007')
        self.assertFalse(check_campaign(sheet('a' * 150000), 'csv', today=TODAY)['ok'])

    def test_fix_refuses_missing_rows_merged_cells_and_bad_field_types(self):
        workbook = Workbook()
        page = workbook.active
        page.append(HEAD.strip().split(','))
        page.append(GOOD.strip().split(','))
        page.merge_cells('B2:C2')
        stream = io.BytesIO()
        workbook.save(stream)
        for row, field in [(5, 'price'), (2, 'sku'), (2, ['price'])]:
            with self.subTest(row=row, field=field), self.assertRaises(HTTPException) as exc:
                apply_edits(stream.getvalue(), 'xlsx', [{'row': row, 'field': field, 'value': '11'}])
            self.assertEqual(exc.exception.status_code, 422)

    def test_every_row_error_is_reported_with_its_column(self):
        result = check_campaign(sheet('雙十一,商品A,00123,100克,abc,1,25,2026-12-01,2026-12-07,全線分店\n',
                                      '雙十一,商品B,00124,100克,20,0,25,2026-12-01,2026-12-07,全線分店\n',
                                      '雙十一,商品C,00125,100克,20,1,25,2026/12/01,2026-12-07,全線分店\n',
                                      '雙十一,商品D,00126,100克,20,1,25,2026-12-01,2026-12-07,\n'), 'csv', today=TODAY)
        self.assertFalse(result['ok'])
        self.assertTrue({(2, 'price', 'error'), (3, 'quantity', 'error'), (4, 'start', 'error')} <= by_row(result))
        self.assertNotIn((5, 'stores', 'error'), by_row(result))   # 門店留空沿用第一行

    def test_omissions_and_doubtful_values_are_reminders(self):
        result = check_campaign(sheet('雙十一,商品A,,,20,1,,2026-12-01,2026-12-07,全線分店\n',
                                      '雙十一,商品B,00124,100克,30,2,15,2026-11-01,2026-11-07,全線分店\n',
                                      '雙十一,商品C,00124,100克,20,1,25,2026-11-01,2026-11-07,全線分店\n'), 'csv', today=TODAY)
        self.assertFalse(any(i['level'] == 'error' for i in result['issues'] if i['row']))
        self.assertTrue({(2, 'sku', 'warning'), (2, 'spec', 'warning'), (2, 'originalPrice', 'warning'),
                         (3, 'originalPrice', 'warning'), (3, 'end', 'warning'), (4, 'sku', 'warning')} <= by_row(result))

    def test_past_shared_end_date_is_reminded_once_on_the_filled_row(self):
        later = '雙十一,商品B,00124,100克,20,1,25,,,\n'
        result = check_campaign(sheet(GOOD.replace('2026-12-07', '2026-11-07'), later, later), 'csv', today=TODAY)
        self.assertEqual([i['row'] for i in result['issues'] if i['field'] == 'end'], [2])

    def test_alcohol_or_oil_without_origin_is_a_reminder(self):
        head = HEAD.rstrip('\n') + ',產地\n'
        data = (head + '雙十一,特級初榨橄欖油,00123,500ml,20,1,25,2026-12-01,2026-12-07,全線分店,\n'
                       '雙十一,菊正宗清酒,00124,720ml,20,1,25,,,,日本\n').encode('utf-8-sig')
        result = check_campaign(data, 'csv', today=TODAY)
        self.assertEqual([i['row'] for i in result['issues'] if i['field'] == 'origin'], [2])

    def test_missing_column_is_a_sheet_level_error(self):
        result = check_campaign('活動名稱,商品名稱\nA,B\n'.encode(), 'csv', today=TODAY)
        self.assertFalse(result['ok'])
        self.assertIsNone(result['issues'][0]['row'])
        self.assertIn('缺少欄位', result['issues'][0]['message'])

    def test_csv_edits_fix_cells_and_add_a_missing_column(self):
        data = ('活動名稱,商品名稱,商品編號,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
                '雙十一,商品A,00123,abc,1,2026-12-01,2026-12-07,全線分店\n').encode('utf-8-sig')
        fixed = apply_edits(data, 'csv', [{'row': 2, 'field': 'price', 'value': '20'}, {'row': 2, 'field': 'spec', 'value': '100克'}])
        rows = parse_campaign(fixed, 'csv')['rows']
        self.assertEqual((rows[0]['price'], rows[0]['spec'], rows[0]['sku']), ('20', '100克', '00123'))

    def test_xlsx_edits_keep_text_codes_and_other_sheets(self):
        book = Workbook(); ws = book.active; ws.title = '活動商品'
        ws.append(HEAD.strip().split(','))
        ws.append(['雙十一', '商品A', '00123', '100克', '20', 1, '25', '2026-12-01', '2026-12-07', '全線分店'])
        book.create_sheet('說明').append(['請勿刪除'])
        buffer = io.BytesIO(); book.save(buffer)
        fixed = apply_edits(buffer.getvalue(), 'xlsx', [{'row': 2, 'field': 'sku', 'value': '00999'}, {'row': 2, 'field': 'badge', 'value': '新'}])
        rows = parse_campaign(fixed, 'xlsx')['rows']
        self.assertEqual((rows[0]['sku'], rows[0]['badge']), ('00999', '新'))
        self.assertEqual(load_workbook(io.BytesIO(fixed))['說明']['A1'].value, '請勿刪除')

    def test_edits_refuse_formulas_unknown_fields_and_the_header(self):
        for edit in ({'row': 2, 'field': 'price', 'value': '=1+1'}, {'row': 2, 'field': 'evil', 'value': '1'}, {'row': 1, 'field': 'price', 'value': '1'}):
            with self.assertRaises(Exception):
                apply_edits(sheet(GOOD), 'csv', [edit])

    def test_api_check_fix_and_submit_require_a_clean_sheet(self):
        buyer, _ = login('buyer')
        bad = sheet('雙十一,商品A,00123,100克,abc,1,25,2026-12-01,2026-12-07,全線分店\n')
        checked = buyer.post('/api/workflow/check?filename=a.csv', content=bad).json()
        self.assertFalse(checked['ok'])
        self.assertEqual(buyer.post('/api/workflow?filename=a.csv', content=bad).status_code, 422)
        fixed = buyer.post('/api/workflow/check/fix?filename=a.csv',
                           json={'sheet': base64.b64encode(bad).decode(), 'edits': [{'row': 2, 'field': 'price', 'value': '20'}]}).json()
        self.assertTrue(fixed['check']['ok'])
        created = buyer.post('/api/workflow?filename=a.csv', content=base64.b64decode(fixed['sheet']))
        self.assertEqual(created.status_code, 200)
        store, _ = login('store')
        self.assertEqual(store.post('/api/workflow/check?filename=a.csv', content=bad).status_code, 403)

    def test_confirmed_reminders_are_recorded_for_marketing(self):
        buyer, _ = login('buyer')
        cid = buyer.post('/api/workflow?filename=a.csv&note=請加新貨標籤',
                         content=sheet('雙十一,商品A,00123,,20,1,25,2026-12-01,2026-12-07,全線分店\n')).json()['campaign_id']
        events = buyer.get(f'/api/workflow/{cid}').json()['events']
        comment = next(e['comment'] for e in events if e['action'] == 'submit')
        self.assertIn('請加新貨標籤', comment)
        self.assertIn('第 2 行：未填規格', comment)

    def test_check_and_submit_use_the_same_product_limit_as_the_editor_import(self):
        # 市場部編輯器匯入任務活動表用 limit=18：19 件的表要在採購檢查／提交時就被擋下，不可建立任務後才匯入失敗。
        rows = [GOOD.replace('商品A', f'商品{n}').replace('00123', f'{n:05d}') for n in range(1, 20)]
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        too_many, fits = sheet(*rows), sheet(*rows[:18])
        self.assertEqual(designer.post('/api/import-campaign?kind=csv&limit=18', content=too_many).status_code, 422)
        check = buyer.post('/api/workflow/check?filename=a.csv', content=too_many).json()
        self.assertFalse(check['ok'])
        self.assertIn('18', check['issues'][0]['message'])
        self.assertEqual(buyer.post('/api/workflow?filename=a.csv', content=too_many).status_code, 422)
        self.assertTrue(buyer.post('/api/workflow/check?filename=a.csv', content=fits).json()['ok'])
        created = buyer.post('/api/workflow?filename=a.csv', content=fits)
        self.assertEqual(created.status_code, 200, created.text)
        task = created.json()['campaign_id']
        attachment = designer.get(f'/api/workflow/{task}/sheet').content
        self.assertEqual(designer.post('/api/import-campaign?kind=csv&limit=18', content=attachment).status_code, 200)
