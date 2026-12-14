"""採購部改價表（推廣貨品詳情）→ 每張海報一個任務。"""
import io
import json

from openpyxl import Workbook

from backend.price_sheet import parse_price_sheet
from backend.test_support import IsolatedAuthTest
from backend.test_workflow import login

SERIAL_START, SERIAL_END = 46346, 46359   # 2026-11-20、2026-12-03


def price_sheet(rows):
    """Same two-row header layout as the real 改價表 (only the columns the importer reads)."""
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = '推廣貨品詳情'
    sheet.append(['', '', '', '改價日期：', '20/11/2026'])
    sheet.append([])
    top = [''] * 70
    for i, v in {0: '序號', 1: '推廣類別', 2: '各款/ 非各款', 3: 'Hero/ 主題', 4: '產品編號', 5: '品牌', 6: '名稱', 53: '短期推廣', 55: 'HK', 57: 'FV'}.items():
        top[i] = v
    sub = [''] * 70
    for i, v in {7: 'P1', 53: '開始日期', 54: '結束日期', 55: '價錢', 56: '件數', 61: '任擇', 63: '備註', 67: '產品條碼', 68: '原產地', 69: '新產品'}.items():
        sub[i] = v
    sheet.append(top)
    sheet.append(sub)
    for r in rows:
        line = [None] * 70
        for i, v in r.items():
            line[i] = v
        line[53], line[54] = SERIAL_START, SERIAL_END
        sheet.append(line)
    out = io.BytesIO()
    workbook.save(out)
    return out.getvalue()


def row(seq, category, code, name, p1, price, qty, extra=None):
    return {0: seq, 1: category, 4: code, 5: '品牌', 6: name, 7: p1, 55: price, 56: qty, **(extra or {})}


ROWS = [
    row(1, '酒', 'WI-1', '* 橙點 * 赤霞珠紅酒 750ml', 98, 79, 1, {68: '澳洲'}),
    row(1, '酒', 'WI-2', '切粒子紅酒 750ml', 98, 79, 1),
    row(2, '酒', 'WI-3', '威士忌 700ml', 300, 280, 1, {63: '不出海報'}),
    row(2, '酒', 'WI-4', '清酒 720ml', 88, 78, 1, {3: 'Hero', 69: 'Y'}),
    row(1, 'Frozen', 'FR-1', '三文魚 300g', 49.9, 79.8, 2),
    row(2, 'Frozen', 'FR-2', '雞扒 1kg', 72.9, 68.9, 1),
    row(2, 'Frozen', 'FR-3', '雞胸 1kg', 68.9, 62.9, 1),
    row(3, '麵', 'NP-1', '烏冬 5s', 30, 25, 1),
    row(None, None, 'XX-1', '只改價 1kg', 10, 8, 1),
]


class PriceSheetTests(IsolatedAuthTest):
    def test_categories_become_posters_with_grouped_slots_hero_first_and_skips(self):
        parsed = parse_price_sheet(price_sheet(ROWS), 'Cycle 21 改價表.xlsx')
        names = [p['name'] for p in parsed['posters']]
        self.assertEqual(names, ['Cycle 21 酒', 'Cycle 21 Frozen／麵'])            # 麵（序號 3）接續 Frozen
        wine = parsed['posters'][0]['records']
        self.assertEqual([r['code'] for r in wine], ['WI-4', 'WI-1'])               # Hero 排最前
        self.assertEqual((wine[0]['badge'], wine[1]['name'], wine[1].get('code2'), wine[1]['spec'], wine[1]['origin']),
                         ('新', '赤霞珠紅酒／切粒子紅酒', 'WI-2', '750ml（各款）', '澳洲'))
        frozen = parsed['posters'][1]['records']
        self.assertEqual((frozen[1]['code2'], frozen[1]['price'], frozen[1]['price2'], frozen[1]['originalPrice2']), ('FR-3', '68.9', '62.9', '68.9'))
        self.assertEqual((frozen[0]['start'], frozen[0]['end'], frozen[0]['stores']), ('2026-11-20', '2026-12-03', '全港分店'))
        self.assertEqual({s['code']: s['reason'] for s in parsed['skipped']},
                         {'WI-3': '改價表註明不出海報', 'XX-1': '沒有推廣類別及序號（只改價，不上海報）'})

    def test_marketing_chooses_products_and_posters_before_tasks_are_created(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        data = price_sheet(ROWS)
        check = buyer.post('/api/workflow/check?filename=改價表.xlsx', content=data).json()
        self.assertTrue(check['ok'], check['issues'])
        self.assertEqual(([p['count'] for p in check['priceSheet']['posters']], len(check['priceSheet']['skipped']), check['readonly']), ([2, 3], 2, True))
        uploaded = buyer.post('/api/workflow?filename=改價表.xlsx&priority=high', content=data).json()
        self.assertEqual((uploaded['posters'], uploaded['slots']), (2, 5))
        self.assertEqual(designer.get('/api/workflow?tab=processing').json()['items'], [])          # 未分配前沒有任務
        pending = designer.get('/api/price-batches?status=pending').json()
        self.assertEqual([b['slotCount'] for b in pending], [5])
        batch = designer.get(f"/api/price-batches/{uploaded['batch']}").json()
        wine, frozen = batch['plan']['posters']
        self.assertEqual((wine['name'], frozen['name'], frozen['slots']), ('酒', 'Frozen／麵', ['9', '10', '12']))
        # 市場部：麵 移到新海報、Hero 酒改名、三文魚不上海報
        plan = {'posters': [{**wine, 'name': '酒 · 聖誕', 'material': 'value'}, {**frozen, 'slots': ['10']},
                            {'id': 'new', 'name': '麵食', 'material': '', 'slots': ['12']}], 'excluded': ['9']}
        self.assertEqual(buyer.put(f"/api/price-batches/{uploaded['batch']}/plan", json={'plan': plan}).status_code, 403)
        saved = designer.put(f"/api/price-batches/{uploaded['batch']}/plan", json={'plan': plan}).json()
        self.assertEqual(saved['plan']['excluded'], ['9'])
        bad = {**plan, 'posters': [*plan['posters'], {'id': 'dup', 'name': 'x', 'slots': ['10']}]}
        self.assertEqual(designer.post(f"/api/price-batches/{uploaded['batch']}/confirm", json={'plan': bad}).status_code, 422)
        done = designer.post(f"/api/price-batches/{uploaded['batch']}/confirm", json={}).json()
        self.assertEqual((done['status'], [c['name'] for c in done['created']]), ('confirmed', ['酒 · 聖誕', 'Frozen／麵', '麵食']))
        tasks = {i['name']: i for i in designer.get('/api/workflow?tab=processing').json()['items']}
        self.assertEqual((tasks['酒 · 聖誕']['material'], tasks['酒 · 聖誕']['created_by'], tasks['麵食']['product_count']), ('value', 'buyer', 1))
        again = designer.post(f"/api/price-batches/{uploaded['batch']}/confirm", json={}).json()      # 回應遺失後重試：取回同一批任務
        self.assertEqual(([c['code'] for c in again['created']], again['existing']), ([c['code'] for c in done['created']], True))
        # 更換改價表：按原有商品編號取回（海報已改名亦可）
        cid = tasks['Frozen／麵']['campaign_id']
        fixed = price_sheet([r if r[4] != 'FR-2' else {**r, 55: 66} for r in ROWS])
        again = buyer.put(f"/api/workflow/{cid}/sheet?filename=v2.xlsx", content=fixed).json()
        sheet = designer.get(f"/api/workflow/{again['campaign_id']}/sheet").content.decode('utf-8-sig')
        self.assertIn('66', sheet)
        self.assertNotIn('NP-1', sheet)

    def test_confirming_an_outdated_plan_is_refused(self):
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        uploaded = buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(ROWS)).json()
        url = f"/api/price-batches/{uploaded['batch']}"
        opened = designer.get(url).json()                                  # 另一個仍開着舊畫面的頁面
        plan = opened['plan']
        first = plan['posters'][0]
        excluded = {**plan, 'posters': [{**first, 'slots': first['slots'][1:]}, *plan['posters'][1:]], 'excluded': first['slots'][:1]}
        saved = designer.put(f'{url}/plan', json={'plan': excluded, 'base': opened['updated_at']})
        self.assertEqual(saved.status_code, 200, saved.text)
        stale = designer.post(f'{url}/confirm', json={'plan': plan, 'base': opened['updated_at']})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(designer.post(f'{url}/confirm', json={'plan': plan}).status_code, 409)   # 沒有 base：只可確認已保存的方案
        self.assertEqual(designer.put(f'{url}/plan', json={'plan': plan, 'base': opened['updated_at']}).status_code, 409)
        self.assertEqual(designer.get(url).json()['plan']['excluded'], first['slots'][:1])   # 已保存的方案不變
        done = designer.post(f'{url}/confirm', json={'plan': saved.json()['plan'], 'base': saved.json()['updated_at']})
        self.assertEqual(done.status_code, 200, done.text)

    def test_dates_must_match_within_a_poster_when_marketing_merges(self):
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        from openpyxl import load_workbook
        workbook = load_workbook(io.BytesIO(price_sheet(ROWS)))
        for cells in workbook['推廣貨品詳情'].iter_rows(min_row=5):
            if cells[4].value == 'NP-1':
                cells[54].value = SERIAL_START + 3
        out = io.BytesIO()
        workbook.save(out)
        uploaded = buyer.post('/api/workflow?filename=改價表.xlsx', content=out.getvalue()).json()
        batch = designer.get(f"/api/price-batches/{uploaded['batch']}").json()
        keys = [k for p in batch['plan']['posters'] for k in p['slots']]
        merged = {'posters': [{'id': 'all', 'name': '全部', 'slots': keys}], 'excluded': []}
        refused = designer.post(f"/api/price-batches/{uploaded['batch']}/confirm", json={'plan': merged})
        self.assertEqual(refused.status_code, 422)
        self.assertIn('一張海報只可有一個推廣期', refused.json()['detail'])
        self.assertEqual(buyer.post(f"/api/price-batches/{uploaded['batch']}/cancel").json()['status'], 'cancelled')

SERIAL_EARLY_END = 46347   # 2026-11-21


class PriceSheetSafetyTests(IsolatedAuthTest):
    def test_products_with_different_dates_never_share_a_slot_or_a_poster_period(self):
        early = row(1, '酒', 'WI-9', '白酒 750ml', 98, 79, 1)
        rows = [row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), early, row(2, '酒', 'WI-2', '清酒 720ml', 88, 78, 1)]
        data = price_sheet(rows)
        # 把 WI-9 的結束日期改為 11月21日（其他為 12月3日）
        from openpyxl import load_workbook
        workbook = load_workbook(io.BytesIO(data))
        sheet = workbook['推廣貨品詳情']
        for cells in sheet.iter_rows(min_row=5):
            if cells[4].value == 'WI-9':
                cells[54].value = SERIAL_EARLY_END
        out = io.BytesIO()
        workbook.save(out)
        parsed = parse_price_sheet(out.getvalue(), 'x.xlsx')
        periods = {(p['records'][0]['start'], p['records'][0]['end']): [r['code'] for r in p['records']] for p in parsed['posters']}
        self.assertEqual(periods, {('2026-11-20', '2026-12-03'): ['WI-1', 'WI-2'], ('2026-11-20', '2026-11-21'): ['WI-9']})
        self.assertTrue(all(any('推廣期' in n for n in p['notices']) for p in parsed['posters']))
        buyer, _ = login('buyer')
        check = buyer.post('/api/workflow/check?filename=x.xlsx', content=out.getvalue()).json()
        self.assertTrue(any('推廣期' in i['message'] and i['level'] == 'warning' for i in check['issues']))   # 須確認，不是「沒有提醒」

    def test_more_than_four_variants_in_a_slot_is_a_reminder_naming_the_missing_codes(self):
        rows = [row(1, '薯片', f'CS-{n}', f'薯片{n} 100g', 10, 18, 2) for n in range(1, 6)]
        poster = parse_price_sheet(price_sheet(rows), 'x.xlsx')['posters'][0]
        record = poster['records'][0]
        self.assertEqual([record.get(k) for k in ('code', 'code2', 'code3', 'code4')], ['CS-1', 'CS-2', 'CS-3', 'CS-4'])
        self.assertTrue(any('CS-5' in n and '只放前 4 款' in n for n in poster['notices']))

    def test_a_non_numeric_slot_number_is_reported_on_its_row(self):
        rows = [row('一', '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), row(2, '酒', 'WI-2', '清酒 720ml', 88, 78, 1)]
        buyer, _ = login('buyer')
        check = buyer.post('/api/workflow/check?filename=x.xlsx', content=price_sheet(rows)).json()
        self.assertFalse(check['ok'])
        error = next(i for i in check['issues'] if i['level'] == 'error')
        self.assertEqual(error['row'], 5)
        self.assertIn('序號須為數字', error['message'])
        refused = buyer.post('/api/workflow?filename=x.xlsx', content=price_sheet(rows))
        self.assertEqual(refused.status_code, 422)
        self.assertIn('第 5 行', refused.json()['detail'])

    def test_two_separately_priced_products_with_different_dates_are_not_paired(self):
        from openpyxl import load_workbook
        rows = [row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), row(1, '酒', 'WI-9', '白酒 750ml', 88, 69, 1)]
        workbook = load_workbook(io.BytesIO(price_sheet(rows)))
        for cells in workbook['推廣貨品詳情'].iter_rows(min_row=5):
            if cells[4].value == 'WI-9':
                cells[54].value = SERIAL_EARLY_END
        out = io.BytesIO()
        workbook.save(out)
        posters = parse_price_sheet(out.getvalue(), 'x.xlsx')['posters']
        self.assertEqual(sorted((p['records'][0]['code'], p['records'][0].get('code2'), p['records'][0]['end']) for p in posters),
                         [('WI-1', None, '2026-12-03'), ('WI-9', None, '2026-11-21')])


class PurchaserConfirmTests(IsolatedAuthTest):
    """採購在檢查頁確認自動切分的活動、商品名稱及 Hero，確認後直接建立任務（不經市場部分配）。"""
    ROWS = [
        row(1, 'TVC', 'HD-1', 'House Blend Nespresso 咖啡膠囊 10s', 45, 74, 2),
        row(1, '至優價', 'HD-1', 'House Blend Nespresso 咖啡膠囊 10s', 45, 74, 2, {3: 'H', 2: 'TVC'}),
        row(1, '至優價', 'HD-2', 'Pike Place Nespresso咖啡膠囊 10s', 45, 74, 2, {3: 'H'}),
        row(1, '至優價', 'HD-3', '焦糖風味Nespresso 咖啡膠囊 10s', 45, 74, 2, {3: 'H'}),
        *[row(n, '至優價', f'BI-{n}', f'餅乾{n} 100g', 10, 18, 2) for n in range(2, 9)],
        row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1),
    ]

    def test_tvc_is_skipped_layout_follows_the_activity_and_ai_names_the_group(self):
        from unittest.mock import patch
        from backend import price_batches
        buyer, _ = login('buyer')
        data = price_sheet(self.ROWS)
        with patch.object(price_batches.vision_llm, 'configured', return_value=True), \
             patch.object(price_batches.vision_llm, 'ask_json', side_effect=lambda prompt, images: {'names': [{'key': '6', 'name': '品牌Nespresso咖啡膠囊'}]}):
            check = buyer.post('/api/workflow/check?filename=Cycle 22.xlsx', content=data).json()
        self.assertTrue(check['ok'], check['issues'])
        self.assertIn('TVC', ' '.join(s['reason'] for s in check['priceSheet']['skipped']))
        batch = check['batch']
        self.assertEqual(batch['status'], 'draft')
        self.assertEqual([(p['name'], p['material']) for p in batch['plan']['posters']], [('Cycle 22 至優價', 'value'), ('Cycle 22 酒', 'wine')])
        coffee = batch['slots']['6']
        self.assertEqual((coffee['record']['brand'], coffee['record']['name'], coffee['aiName'], len(coffee['items'])),
                         ('品牌', 'Nespresso咖啡膠囊', True, 3))                     # 品牌不重複
        self.assertEqual(buyer.get('/api/price-batches').json(), [])           # 草稿不在待分配列表
        # 採購改名、把餅乾2 設為 Hero、確認 → 直接建立兩個任務
        plan = {**batch['plan'], 'overrides': {'6': {'name': '星巴克 Nespresso 咖啡膠囊'}, '9': {'hero': True}}}
        done = buyer.post(f"/api/price-batches/{batch['id']}/confirm", json={'plan': plan, 'base': batch['updated_at'], 'options': {'priority': 'high', 'note': '請用新底圖'}}).json()
        self.assertEqual([c['name'] for c in done['created']], ['Cycle 22 至優價', 'Cycle 22 酒'])
        designer, _ = login('designer')
        item = designer.get(f"/api/workflow/{done['created'][0]['campaign_id']}").json()
        self.assertEqual((item['material'], item['priority'], item['created_by']), ('value', 'high', 'buyer'))
        self.assertIn('Cycle 22', item['activity_label'])
        sheet = designer.get(f"/api/workflow/{item['campaign_id']}/sheet").content.decode('utf-8-sig').splitlines()
        self.assertIn('星巴克 Nespresso 咖啡膠囊', sheet[1])                    # Hero 排第一格
        self.assertIn('"2,3,3"', sheet[1])                                       # 兩格 Hero 放大在第一行
        self.assertIn('餅乾2', sheet[2])

    def test_only_the_uploader_or_marketing_confirms_a_draft(self):
        buyer, _ = login('buyer')
        other, _ = login('other')
        batch = buyer.post('/api/workflow/check?filename=x.xlsx', content=price_sheet(self.ROWS)).json()['batch']
        self.assertEqual(other.post(f"/api/price-batches/{batch['id']}/confirm", json={}).status_code, 403)
        refused = buyer.post(f"/api/price-batches/{batch['id']}/confirm", json={'plan': {**batch['plan'], 'overrides': {'6': {'name': ' '}}}})
        self.assertEqual(refused.status_code, 422)


class PriceSheetActivityTests(IsolatedAuthTest):
    def test_a_price_sheet_for_a_calendar_activity_keeps_suggested_layouts_and_takes_its_dates(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        # 小周活動只預設 A3 至優價；改價表建議的 酒／急凍 版式及「自動」都可確認，不會出現「請選擇此活動的宣傳物料」
        activity = designer.post('/api/activities', json={'name': '11/27 至優價／超抵價（7日）', 'start': '2026-11-27', 'end': '2026-12-03',
                                                          'deadline': '2026-11-16', 'materials': ['value']}).json()
        uploaded = buyer.post(f"/api/workflow?filename=改價表.xlsx&activity={activity['id']}&due=2030-01-01", content=price_sheet(ROWS)).json()
        batch = designer.get(f"/api/price-batches/{uploaded['batch']}").json()
        plan = {**batch['plan'], 'posters': [{**batch['plan']['posters'][0], 'material': ''}, *batch['plan']['posters'][1:]]}
        done = designer.post(f"/api/price-batches/{uploaded['batch']}/confirm", json={'plan': plan, 'base': batch['updated_at']}).json()
        self.assertEqual(done['status'], 'confirmed')
        items = designer.get('/api/workflow?tab=processing').json()['items']
        self.assertEqual({(i['due_date'], (i['lock_at'] or '')[:10]) for i in items}, {('2026-11-17', '2026-11-20')})
        self.assertNotIn(activity['id'], [a['id'] for a in buyer.get('/api/activities/due').json()])


class ReviewFixTests(IsolatedAuthTest):
    def upload(self, rows):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        uploaded = buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(rows)).json()
        done = designer.post(f"/api/price-batches/{uploaded['batch']}/confirm", json={}).json()
        return buyer, designer, {c['name']: c['campaign_id'] for c in done['created']}

    def test_replacing_a_sheet_keeps_a_slot_whose_variants_swapped_order(self):
        rows = [row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), row(1, '酒', 'WI-2', '白酒 750ml', 98, 79, 1), row(2, '酒', 'WI-4', '清酒 720ml', 88, 78, 1)]
        buyer, designer, tasks = self.upload(rows)
        swapped = [rows[1], rows[0], rows[2]]                       # 同一格 A、B 改成 B、A
        again = buyer.put(f"/api/workflow/{tasks['酒']}/sheet?filename=v2.xlsx", content=price_sheet(swapped))
        self.assertEqual(again.status_code, 200, again.text)
        sheet = designer.get(f"/api/workflow/{tasks['酒']}/sheet").content.decode('utf-8-sig')
        self.assertTrue(all(code in sheet for code in ('WI-1', 'WI-2', 'WI-4')), sheet)
        self.assertNotIn('少了', designer.get(f"/api/workflow/{tasks['酒']}").json()['events'][0]['comment'])

    def test_replacing_one_poster_does_not_pull_in_the_same_code_from_another_poster(self):
        rows = [row(1, '酒', 'P1', '紅酒 750ml', 98, 10, 1), row(1, '麵', 'P1', '紅酒 750ml', 98, 12, 1)]
        buyer, designer, tasks = self.upload(rows)
        self.assertEqual(sorted(tasks), ['酒', '麵'])
        newer = [row(1, '酒', 'P1', '紅酒 750ml', 98, 9, 1), row(1, '麵', 'P1', '紅酒 750ml', 98, 11, 1)]
        again = buyer.put(f"/api/workflow/{tasks['酒']}/sheet?filename=v2.xlsx", content=price_sheet(newer))
        self.assertEqual(again.status_code, 200, again.text)
        import csv as _csv, io as _io
        sheet = list(_csv.DictReader(_io.StringIO(designer.get(f"/api/workflow/{tasks['酒']}/sheet").content.decode('utf-8-sig'))))
        self.assertEqual([r['優惠總價'] for r in sheet], ['9'])          # 只有本張的 P1，不可串入另一張的 $11

    def test_an_invalid_date_in_a_replacement_sheet_is_refused(self):
        from openpyxl import load_workbook
        rows = [row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), row(2, '酒', 'WI-4', '清酒 720ml', 88, 78, 1)]
        buyer, _, tasks = self.upload(rows)
        book = load_workbook(io.BytesIO(price_sheet(rows)))
        for cells in book['推廣貨品詳情'].iter_rows(min_row=5):
            if cells[4].value == 'WI-4':
                cells[53].value = '下星期'
        out = io.BytesIO(); book.save(out)
        refused = buyer.put(f"/api/workflow/{tasks['酒']}/sheet?filename=v2.xlsx", content=out.getvalue())
        self.assertEqual(refused.status_code, 422)
        self.assertIn('WI-4', refused.json()['detail'])

    def test_a_slot_cannot_appear_twice_in_one_poster(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        uploaded = buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(ROWS)).json()
        plan = designer.get(f"/api/price-batches/{uploaded['batch']}").json()['plan']
        first = plan['posters'][0]
        doubled = {**plan, 'posters': [{**first, 'slots': first['slots'] + first['slots'][:1]}, *plan['posters'][1:]]}
        self.assertEqual(designer.post(f"/api/price-batches/{uploaded['batch']}/confirm", json={'plan': doubled}).status_code, 422)

    def test_the_second_separately_priced_product_keeps_its_new_and_hero_marks(self):
        rows = [row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), row(1, '酒', 'WI-9', '白酒 750ml', 88, 69, 1, {3: 'Hero', 69: 'Y'})]
        poster, = parse_price_sheet(price_sheet(rows), 'x.xlsx')['posters']
        slot, = poster['slots']
        self.assertEqual((slot['record'].get('code2'), slot['record']['badge'], slot['hero']), ('WI-9', '新', True))


class SheetLimitTests(IsolatedAuthTest):
    def test_rows_beyond_an_under_reported_sheet_range_are_still_read(self):
        import re as _re, zipfile as _zipfile
        rows = [row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), row(2, '酒', 'WI-4', '清酒 720ml', 88, 78, 1)]
        source, out = _zipfile.ZipFile(io.BytesIO(price_sheet(rows))), io.BytesIO()
        with _zipfile.ZipFile(out, 'w') as target:
            for info in source.infolist():
                data = source.read(info)
                if info.filename == 'xl/worksheets/sheet1.xml':       # 匯出程式記錄的範圍只到第 5 行（漏了最後一件）
                    data = _re.sub(rb'<dimension ref="[^"]+"/>', b'<dimension ref="A1:BR5"/>', data)
                target.writestr(info, data)
        posters = parse_price_sheet(out.getvalue(), 'x.xlsx')['posters']
        self.assertEqual(sorted(s['record']['code'] for p in posters for s in p['slots']), ['WI-1', 'WI-4'])

    def test_more_than_sixty_posters_is_refused_instead_of_truncated(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        rows = [row(n, '酒', f'WI-{n}', f'紅酒{n} 750ml', 98, 79, 1) for n in range(1, 62)]
        # 同一推廣類別超過 30 格仍可上傳（市場部分配時拆開）；另建批次，測試市場部確認分配時的 60 張上限。
        self.assertEqual(buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(rows)).status_code, 200)
        from backend.price_batches import create_batch
        uploaded = create_batch({'username': 'buyer', 'name': '採購', 'permissions': ['submit']}, price_sheet(rows), '改價表.xlsx', {})
        plan = designer.get(f"/api/price-batches/{uploaded['batch']}").json()['plan']
        keys = [k for p in plan['posters'] for k in p['slots']]
        self.assertEqual(len(keys), 61)
        many = {**plan, 'posters': [{'id': f'p{i}', 'name': f'海報{i}', 'material': '', 'slots': [k]} for i, k in enumerate(keys)]}
        refused = designer.post(f"/api/price-batches/{uploaded['batch']}/confirm", json={'plan': many})
        self.assertEqual(refused.status_code, 422)
        self.assertIn('60', refused.json()['detail'])


class BatchRaceTests(IsolatedAuthTest):
    """取消／保存執行到一半時另一人「確認」：狀態、分配記錄與已建立的任務須一致。"""
    def setUp(self):
        super().setUp()
        buyer, _ = login('buyer')
        login('designer')
        self.batch = buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(ROWS)).json()['batch']
        self.designer = {'username': 'designer', 'name': '李設計', 'permissions': ['view', 'edit']}

    def race(self, action):
        import threading, time
        from unittest.mock import patch
        from backend import price_batches
        real, outcome = price_batches.get_row, {}
        def confirm_meanwhile():
            try:
                outcome['confirm'] = price_batches.confirm(self.designer, self.batch)
            except Exception as exc:
                outcome['confirm'] = exc
        def slow_get_row(db, batch_id):
            row = real(db, batch_id)
            if 'thread' not in outcome:                     # 只在第一次讀取時插入另一人的確認
                outcome['thread'] = threading.Thread(target=confirm_meanwhile); outcome['thread'].start(); time.sleep(.3)
            return row
        with patch.object(price_batches, 'get_row', slow_get_row):
            try:
                outcome['action'] = action()
            except Exception as exc:
                outcome['action'] = exc
        outcome['thread'].join(10)
        db = price_batches.connect()
        try:
            row = price_batches.get_row(db, self.batch)
        finally:
            db.close()
        return outcome, row

    def test_cancel_and_confirm_at_once_never_leave_tasks_under_a_cancelled_batch(self):
        from backend import price_batches
        outcome, row = self.race(lambda: price_batches.cancel(self.designer, self.batch))
        tasks = json.loads(row['tasks'])
        self.assertFalse(row['status'] == 'cancelled' and tasks, (row['status'], tasks))
        self.assertEqual(row['status'] == 'confirmed', bool(tasks))

    def test_saving_while_confirming_does_not_change_the_confirmed_plan(self):
        from backend import price_batches
        plan = price_batches.get_batch(self.designer, self.batch)['plan']
        renamed = {**plan, 'posters': [{**plan['posters'][0], 'name': '改了名'}, *plan['posters'][1:]]}
        outcome, row = self.race(lambda: price_batches.save_plan(self.designer, self.batch, renamed))
        if row['status'] == 'confirmed':
            names = [p['name'] for p in json.loads(row['plan'])['posters']]
            created = [c['name'] for c in json.loads(row['tasks'])]
            self.assertEqual(names, created)               # 分配記錄與建立的任務一致


class SheetValueTests(IsolatedAuthTest):
    def test_every_variant_in_a_slot_can_be_recognised(self):
        from backend.price_sheet import slot
        item = lambda n: {'name': n, 'code': n[:3], 'brand': '', 'p1': '30', 'price': '20', 'qty': '1', 'variants': False, 'new': False,
                          'origin': '', 'hero': False, 'itemCategory': '', 'row': 1, 'start': '', 'end': ''}
        cases = {('意大利麵 500g', '意大利麵醬 300g'): ('意大利麵／意大利麵醬', '500g／300g（各款）'),   # 短名稱被長名稱包含
                 ('苹果汁250ml', '橙汁250ml'): ('苹果汁／橙汁', '250ml（各款）'),                       # 容量緊貼名稱
                 ('樂事原味薯片 70g', '樂事燒烤薯片 70g', '樂事黃瓜薯片 70g'): ('樂事原味／燒烤／黃瓜薯片', '70g（各款）'),
                 ('赤霞珠紅酒 750ml', '切粒子紅酒 750ml'): ('赤霞珠紅酒／切粒子紅酒', '750ml（各款）')}
        for names, expected in cases.items():
            record = slot([item(n) for n in names], 1)['record']
            self.assertEqual((record['name'], record['spec']), expected, names)
        wines = [{**item('赤霞珠紅酒 750ml'), 'origin': '澳洲'}, {**item('切粒子紅酒 750ml'), 'origin': '法國'}]
        merged = slot(wines, 5)
        self.assertEqual(merged['record']['origin'], '澳洲')
        self.assertTrue(any('各款產地不同' in n and '法國' in n for n in merged['notices']))   # 不可默默只留一個產地
        # 同一格兩款品牌、品類不同：品牌全部列出，品類用第一款，兩者都要提醒。
        mixed = slot([{**item('米 1kg'), 'brand': '金像', 'itemCategory': '朱古力'}, {**item('麵 1kg'), 'brand': '日清', 'itemCategory': '酒類'}], 8)
        self.assertEqual((mixed['record']['brand'], mixed['record']['category']), ('金像／日清', '朱古力'))
        self.assertTrue(any('各款品牌不同' in n and '日清' in n for n in mixed['notices']))
        self.assertTrue(any('各款品類不同' in n and '酒類' in n for n in mixed['notices']))
        # 只有部分款式認得出規格：認得出的保留並提醒；中文單位（克）亦是規格。
        partial = slot([item('米 1kg'), item('麵')], 9)
        self.assertEqual((partial['record']['name'], partial['record']['spec']), ('米／麵', '1kg（各款）'))
        self.assertTrue(any('認不出規格' in n and '麵：認不出' in n for n in partial['notices']))
        grams = slot([item('米 500克'), item('麵 1kg')], 10)
        self.assertEqual((grams['record']['name'], grams['record']['spec']), ('米／麵', '500克／1kg（各款）'))
        self.assertFalse(any('認不出規格' in n for n in grams['notices']))
        # 四種以上規格全部保留；放不下時規格留空並提醒各款規格（不可截斷成部分規格）。
        juices = slot([item(f'果汁{v}ml') for v in (200, 250, 300, 500)], 6)
        self.assertEqual(juices['record']['spec'], '200ml／250ml／300ml／500ml（各款）')
        self.assertFalse(any('規格太長' in n for n in juices['notices']))
        many = slot([item(f'果汁{v}ml') for v in range(1000, 1030)], 7)
        self.assertEqual(many['record']['spec'], '（各款）')
        self.assertTrue(any('規格太長' in n and '1029ml' in n for n in many['notices']))

    def test_slots_follow_the_serial_numbers_not_the_row_order(self):
        rows = [row(3, '酒', 'WI-3', '清酒 720ml', 88, 78, 1), row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), row(2, '酒', 'WI-2', '白酒 750ml', 98, 69, 1)]
        poster, = parse_price_sheet(price_sheet(rows), 'x.xlsx')['posters']
        self.assertEqual([s['record']['code'] for s in poster['slots']], ['WI-1', 'WI-2', 'WI-3'])

    def test_a_three_decimal_price_is_not_silently_rounded(self):
        from backend.workflow import check_price_sheet
        number = check_price_sheet(price_sheet([row(1, '酒', 'WI-1', '紅酒 750ml', 98, 12.345, 1)]), 'x.xlsx')
        text = check_price_sheet(price_sheet([row(1, '酒', 'WI-1', '紅酒 750ml', 98, '12.345', 1)]), 'x.xlsx')
        self.assertFalse(number['ok'])                                  # 數字格式與文字格式一樣報錯
        self.assertEqual(number['ok'], text['ok'])
        self.assertEqual(parse_price_sheet(price_sheet([row(1, '酒', 'WI-1', '紅酒 750ml', 98, 12.3, 1)]), 'x.xlsx')['posters'][0]['records'][0]['price'], '12.3')


class BatchDateTests(IsolatedAuthTest):
    def test_confirming_with_an_invalid_due_date_creates_nothing(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        batch = buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(ROWS)).json()['batch']
        for options in ({'due': 'not-a-date'}, {'due': '2027-02-31'}, {'lock_at': 'not-a-date'}):
            refused = designer.post(f'/api/price-batches/{batch}/confirm', json={'options': options})
            self.assertEqual(refused.status_code, 422, options)
        self.assertEqual(designer.get('/api/workflow?tab=processing').json()['items'], [])
        self.assertEqual(designer.post(f'/api/price-batches/{batch}/confirm', json={'options': {'due': '2027-01-05'}}).status_code, 200)


class SheetRowReportTests(IsolatedAuthTest):
    """要上海報的行不可默默消失：缺產品編號、價錢格式錯誤都要報錯，讓採購看到。"""
    def test_a_row_without_a_product_code_is_reported_not_dropped(self):
        buyer, _ = login('buyer')
        rows = [row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1), row(2, '酒', None, '清酒 720ml', 88, 78, 1)]
        parsed = parse_price_sheet(price_sheet(rows), 'x.xlsx')
        self.assertEqual([(e['row'], '產品編號' in e['message'], '清酒' in e['message']) for e in parsed['errors']], [(6, True, True)])
        check = buyer.post('/api/workflow/check?filename=x.xlsx', content=price_sheet(rows)).json()
        self.assertFalse(check['ok'])
        self.assertEqual(buyer.post('/api/workflow?filename=x.xlsx', content=price_sheet(rows)).status_code, 422)
        # 只改價（沒有類別及序號）或註明不出海報的行仍照舊略過
        quiet = [rows[0], row(None, None, None, '只改價', 10, 8, 1), row(2, '酒', None, '清酒 720ml', 88, 78, 1, {63: '不出海報'})]
        self.assertEqual(parse_price_sheet(price_sheet(quiet), 'x.xlsx')['errors'], [])

    def test_a_malformed_amount_is_refused_not_read_as_another_number(self):
        from backend.price_sheet import money
        self.assertEqual([money(v) for v in ('$12', '$ 12.5', '1$2', '$$12', '12$', '12.3.4')], ['12', '12.5', '', '', '', ''])
        buyer, _ = login('buyer')
        data = price_sheet([row(1, '酒', 'WI-1', '紅酒 750ml', 98, '1$2', 1), row(2, '酒', 'WI-2', '白酒 750ml', 98, '$20', 1)])
        parsed = parse_price_sheet(data, 'x.xlsx')
        self.assertEqual([(e['code'], '1$2' in e['message']) for e in parsed['errors']], [('WI-1', True)])
        self.assertEqual([r['price'] for r in parsed['posters'][0]['records']], ['20'])
        self.assertFalse(buyer.post('/api/workflow/check?filename=x.xlsx', content=data).json()['ok'])
        p1 = parse_price_sheet(price_sheet([row(1, '酒', 'WI-1', '紅酒 750ml', '9$8', 79, 1)]), 'x.xlsx')
        self.assertEqual([e['code'] for e in p1['errors']], ['WI-1'])

    def test_an_unreadable_price_is_an_error_but_an_empty_price_is_still_skipped(self):
        rows = [row(1, '酒', 'WI-1', '紅酒 750ml', 98, '待定', 1), row(2, '酒', 'WI-2', '白酒 750ml', 98, None, 1), row(3, '酒', 'WI-3', '清酒 720ml', 88, 78, 1)]
        parsed = parse_price_sheet(price_sheet(rows), 'x.xlsx')
        self.assertEqual([(e['code'], '待定' in e['message']) for e in parsed['errors']], [('WI-1', True)])
        self.assertEqual({s['code']: s['reason'] for s in parsed['skipped']}, {'WI-2': '沒有短期推廣 HK 價錢'})
        buyer, _ = login('buyer')
        self.assertFalse(buyer.post('/api/workflow/check?filename=x.xlsx', content=price_sheet(rows)).json()['ok'])


class ReplaceKeepsEditsTests(IsolatedAuthTest):
    """更換改價表：新表沒改的欄位沿用採購確認時的修改（改名、Hero、版式分行）。"""
    ROWS = [row(n, '至優價', f'C{n}', f'餅乾{n} 100g', 30, 20, 1) for n in range(1, 6)]

    def confirmed_task(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        batch = buyer.post('/api/workflow/check?filename=v1.xlsx', content=price_sheet(self.ROWS)).json()['batch']
        key = next(k for k, s in batch['slots'].items() if s['record']['code'] == 'C4')
        plan = {**batch['plan'], 'overrides': {key: {'name': '牛油曲奇', 'hero': True}}}
        done = buyer.post(f"/api/price-batches/{batch['id']}/confirm", json={'plan': plan, 'base': batch['updated_at']}).json()
        task = done['created'][0]['campaign_id']
        return buyer, designer, task

    def sheet_rows(self, client, task):
        import csv
        return list(csv.DictReader(io.StringIO(client.get(f'/api/workflow/{task}/sheet').content.decode('utf-8-sig'))))

    def test_replacing_with_a_price_change_keeps_the_rename_hero_and_layout(self):
        buyer, designer, task = self.confirmed_task()
        before = self.sheet_rows(designer, task)
        self.assertEqual((before[0]['code'], before[0]['商品名稱'], before[0]['每行商品數']), ('C4', '牛油曲奇', '1,4'))
        rows = [dict(r) for r in self.ROWS]
        rows[1][55] = 19                                                   # 只改 C2 價錢 20→19
        again = buyer.put(f'/api/workflow/{task}/sheet?filename=v2.xlsx', content=price_sheet(rows))
        self.assertEqual(again.status_code, 200, again.text)
        after = self.sheet_rows(designer, task)
        self.assertEqual([r['code'] for r in after], ['C4', 'C1', 'C2', 'C3', 'C5'])
        self.assertEqual((after[0]['商品名稱'], after[0]['每行商品數']), ('牛油曲奇', '1,4'))
        self.assertEqual(next(r['優惠總價'] for r in after if r['code'] == 'C2'), '19')

    def test_a_change_made_in_the_new_sheet_itself_wins_over_the_earlier_edit(self):
        buyer, designer, task = self.confirmed_task()
        rows = [dict(r) for r in self.ROWS]
        rows[3][6] = '朱古力曲奇 100g'                                       # 採購在新表改了 C4 名稱
        self.assertEqual(buyer.put(f'/api/workflow/{task}/sheet?filename=v2.xlsx', content=price_sheet(rows)).status_code, 200)
        after = self.sheet_rows(designer, task)
        self.assertEqual((after[0]['code'], after[0]['商品名稱']), ('C4', '朱古力曲奇'))   # Hero 仍保留

    def test_a_price_sheet_poster_over_the_limit_is_flagged_at_check(self):
        # 改價表的海報可由市場部分開（確認時才限 18 格）：檢查時提醒，不擋提交。
        from backend.workflow import check_price_sheet
        rows = [row(n, '至優價', f'C{n}', f'餅乾{n} 100g', 30, 20, 1) for n in range(1, 20)]
        check = check_price_sheet(price_sheet(rows), 'x.xlsx')
        self.assertTrue(check['ok'], check['issues'])
        self.assertTrue(any('最多 18 格' in i['message'] and i['level'] == 'warning' for i in check['issues']))

    def test_a_category_over_thirty_slots_still_reaches_allocation(self):
        # 超過 30 格亦只是提醒：市場部分配時拆成多張（每張最多 18 格），採購不用先拆源文件。
        from backend.workflow import check_price_sheet
        for slots in (31, 200, 250):   # 內部生成的活動表（表頭＋商品行）亦不受一般上傳的 200 行讀取上限限制
            rows = [row(n, '至優價', f'C{n}', f'餅乾{n} 100g', 30, 20, 1) for n in range(1, slots + 1)]
            check = check_price_sheet(price_sheet(rows), 'x.xlsx')
            self.assertTrue(check['ok'], (slots, [i for i in check['issues'] if i['level'] == 'error'][:3]))
            self.assertEqual(check['priceSheet']['posters'][0]['count'], slots)

    def test_every_pending_sheet_is_listed_and_long_names_are_refused_not_cut(self):
        from backend import price_batches, workflow
        designer, _ = login('designer')
        db = price_batches.connect()
        with db:
            for n in range(101):
                stamp = f'2026-12-01T00:{n // 60:02d}:{n % 60:02d}+00:00'
                db.execute("INSERT INTO price_batches(id,filename,status,created_by,created_by_name,created_at,updated_at,options,slots,plan,skipped) "
                           "VALUES(?,?,'pending','buyer','陳採購',?,?,'{}','{}',?,'[]')", (f'b{n}', f'{n}.xlsx', stamp, stamp, '{"posters":[],"excluded":[]}'))
        db.close()
        listed = designer.get('/api/price-batches?status=pending').json()
        self.assertEqual(len(listed), 101)
        self.assertIn('b0', [b['id'] for b in listed])                                    # 最早一份仍在列表
        buyer, _ = login('buyer')
        batch = buyer.post('/api/workflow/check?filename=x.xlsx', content=price_sheet(ROWS)).json()['batch']
        key = batch['plan']['posters'][0]['slots'][0]
        long = buyer.post(f"/api/price-batches/{batch['id']}/confirm", json={'plan': {**batch['plan'], 'overrides': {key: {'name': '餅' * 101}}}})
        self.assertEqual(long.status_code, 422)
        self.assertIn('最多 100 字', long.json()['detail'])

    def test_an_imported_name_over_the_limit_is_flagged_and_never_cut(self):
        from backend.workflow import check_price_sheet
        buyer, _ = login('buyer')
        long_name = '餅' * 100 + 'X'                                  # 最後一字是型號
        data = price_sheet([row(1, '至優價', 'C1', long_name, 30, 20, 1), row(2, '至優價', 'C2', '曲奇 100g', 30, 20, 1)])
        check = check_price_sheet(data, 'x.xlsx')
        self.assertTrue(check['ok'], check['issues'])                   # 可進入確認，在確認頁縮短
        self.assertTrue(any('101 字' in i['message'] and i['level'] == 'warning' for i in check['issues']))
        batch = buyer.post('/api/workflow/check?filename=x.xlsx', content=data).json()['batch']
        refused = buyer.post(f"/api/price-batches/{batch['id']}/confirm", json={'plan': batch['plan']})
        self.assertEqual(refused.status_code, 422)                       # 不可截斷後照樣建立任務
        self.assertIn('101 字', refused.json()['detail'])
        key = next(k for k, s in batch['slots'].items() if s['record']['code'] == 'C1')
        base = buyer.get(f"/api/price-batches/{batch['id']}").json()['updated_at']
        fixed = buyer.post(f"/api/price-batches/{batch['id']}/confirm",
                           json={'plan': {**batch['plan'], 'overrides': {key: {'name': '餅乾 X'}}}, 'base': base})
        self.assertEqual(fixed.status_code, 200, fixed.text)

    def test_a_long_brand_from_the_sheet_reaches_the_confirm_page(self):
        from backend.workflow import check_price_sheet
        rows = [row(1, '至優價', 'C1', '曲奇 100g', 30, 20, 1, {5: '牌' * 61}), row(2, '至優價', 'C2', '曲奇 200g', 30, 20, 1)]
        check = check_price_sheet(price_sheet(rows), 'x.xlsx')
        self.assertTrue(check['ok'], [i for i in check['issues'] if i['level'] == 'error'])
        self.assertTrue(any('品牌有 61 字，超過 60 字上限' in i['message'] for i in check['issues']))
