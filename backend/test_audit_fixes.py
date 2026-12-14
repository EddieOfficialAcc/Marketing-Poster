"""Regressions from the 2026-12-11 audit: A3 derivation, sheet checks, deliverables, price batches and the promo calendar."""
import io
import json
import zipfile
from datetime import date
from unittest.mock import patch

from openpyxl import load_workbook

from backend import archives, deliverables, workflow
from backend.campaigns import parse_rows
from backend.test_materials import calendar_xlsx
from backend.test_price_sheet import price_sheet, row as price_row
from backend.test_support import IsolatedAuthTest
from backend.test_workflow import login
from backend.test_workflow_locks import LockBase, A3PaperBase


def set_row(campaign_id, **values):
    db = workflow.connect()
    with db:
        db.execute('UPDATE workflow SET ' + ','.join(f'{k}=?' for k in values) + ' WHERE campaign_id=?', (*values.values(), campaign_id))
    db.close()


class DeriveChecksTests(A3PaperBase):
    def derive(self, campaign_id=None):
        products = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        return self.buyer.post(f'/api/workflow/{campaign_id or self.cid}/derive', json={'nodeIds': [products[0]['id']], 'theme': 'value'})

    def test_a_deadline_locked_a2_without_purchase_checks_cannot_derive(self):
        self.save()
        set_row(self.cid, status='in_design', lock_at='2000-01-01T00:00:00+00:00')
        self.assertEqual(workflow.enforce_deadlines(), [self.cid])
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}').json()['status'], 'final_review')
        refused = self.derive()
        self.assertEqual(refused.status_code, 409)
        self.assertIn('自動鎖定', refused.json()['detail'])

    def test_an_a3_cannot_derive_another_a3(self):
        self.save(); self.lock()
        new = self.derive().json()['campaign_id']
        set_row(new, status='final_review')
        products = self.buyer.get(f'/api/workflow/{new}').json()['review']['products']
        refused = self.buyer.post(f'/api/workflow/{new}/derive', json={'nodeIds': [products[0]['id']], 'theme': 'value'})
        self.assertEqual(refused.status_code, 409)

    def test_an_a3_of_an_activity_keeps_the_activity_due_date_and_lock(self):
        from backend.materials import activity_dates
        activity = self.designer.post('/api/activities', json={'name': '1月友好BUY', 'start': '2027-01-01', 'end': '2027-01-31', 'materials': ['a2']}).json()
        set_row(self.cid, activity_id=activity['id'])
        self.save(); self.lock()
        item = self.designer.get(f"/api/workflow/{self.derive().json()['campaign_id']}").json()
        due, lock = activity_dates(activity['id'])
        self.assertEqual((item['due_date'], item['lock_at']), (due, workflow.parse_moment(lock).isoformat()))

    def test_a_swapped_picture_of_a_product_without_a_code_is_caught(self):
        image = self.data['project']['products'][0]['imageUrl']
        node = {'type': 'product', 'id': 'rice', 'productId': 'p101', 'name': '米', 'price': '30', 'quantity': 1, 'x': 40, 'y': 200, 'w': 240, 'h': 300,
                'pictures': [{'id': 'pic', 'productId': 'p101'}]}
        self.data['project'].update(nodes=[node], products=[{'id': 'p101', 'name': '米', 'externalId': '101', 'imageUrl': image}])
        self.save(); self.lock()
        new = self.derive().json()['campaign_id']
        project = workflow.latest_project(new)
        swapped = {**project, 'revision': 2, 'archiveCampaignId': new,
                   'products': [{'id': 'p202', 'name': '米', 'externalId': '202', 'imageUrl': image}],
                   'nodes': [{**project['nodes'][0], 'productId': 'p202', 'pictures': [{'id': 'pic', 'productId': 'p202'}]}]}
        self.assertEqual(self.save({**self.data, 'campaignId': new, 'project': swapped}).status_code, 200)
        self.assertTrue(workflow.sheet_mismatch(new))
        self.designer.post(f'/api/workflow/{new}/action', json={'action': 'claim'})
        refused = self.designer.post(f'/api/workflow/{new}/action', json={'action': 'confirm_round'})
        self.assertEqual(refused.status_code, 409)


class PairMatchingTests(IsolatedAuthTest):
    def test_swapping_two_cards_does_not_change_the_item_id_check(self):
        products = [{'id': f'p{i}', 'externalId': i} for i in ('101', '202', '303')]
        card = lambda nid, second: {'type': 'product', 'id': nid, 'productId': 'p101', 'name': '雙拼', 'price': '10', 'quantity': 1,
                                    'pictures': [{'productId': 'p101', 'code': 'A'}, {'productId': second, 'code': 'B'}]}
        rows = [{'sku': 'A', 'code': 'A', 'code2': 'B', 'name': '雙拼', 'price': '10', 'quantity': 1, 'productid': '101', 'productid2': i}
                for i in ('202', '303')]
        for nodes in ([card('x', 'p202'), card('y', 'p303')], [card('y', 'p303'), card('x', 'p202')]):
            project = {'products': products, 'nodes': nodes}
            matched, _ = workflow.match_sheet_rows(project, rows)
            self.assertEqual([matched[i]['id'] for i in range(2)], ['x', 'y'])
            self.assertEqual([workflow.item_id_problems(project, matched[i], r) for i, r in enumerate(rows)], [[], []])


HEADERS = ['活動名稱', '商品名稱', '商品編號', '優惠總價', '優惠件數', '開始日期', '結束日期', '適用門店']
ROW = ['會員活動', '秋田米', 'ABC', '33', '1', '2026-11-01', '2026-11-30', '門店 A']


class SheetCheckTests(IsolatedAuthTest):
    def test_a_second_item_id_needs_the_second_code(self):
        result = parse_rows([HEADERS + ['Item_ID2'], ROW + ['456']])
        self.assertEqual([i['field'] for i in result['issues']], ['code2'])
        ok = parse_rows([HEADERS + ['商品編號2', 'Item_ID2'], ROW + ['DEF', '456']])
        self.assertEqual((ok['errors'], ok['rows'][0]['productid2']), ([], '456'))

    def test_long_origin_and_category_are_errors_not_truncated(self):
        for header in ('產地', '品類'):
            result = parse_rows([HEADERS + [header], ROW + ['字' * 41]])
            self.assertEqual(len(result['issues']), 1)
            self.assertIn('40', result['issues'][0]['message'])
            self.assertEqual(parse_rows([HEADERS + [header], ROW + ['字' * 40]])['errors'], [])


class BarcodeAndFileNameTests(IsolatedAuthTest):
    def test_one_code_with_several_pos_items_is_reported_not_guessed(self):
        items = {'1': {'code': 'X', 'name': '', 'barcodes': ['111']}, '2': {'code': 'X', 'name': '', 'barcodes': ['222']}}
        with patch.object(deliverables, 'lookup_items', return_value=items):
            found, problem = deliverables.barcodes_for(['X'])
        self.assertEqual(found, {'X': [deliverables.AMBIGUOUS]})
        self.assertIn('X', problem)

    def test_codes_differing_only_in_case_still_get_the_barcode(self):
        with patch.object(deliverables, 'lookup_items', return_value={'1': {'code': 'ABC', 'name': '', 'barcodes': ['001234']}}):
            self.assertEqual(deliverables.barcodes_for(['abc']), ({'abc': ['001234']}, None))

    def test_excel_file_names_follow_the_stored_image_format_like_the_zip(self):
        digest = 'c' * 64
        project = {'campaign': {}, 'products': [{'id': 'p', 'name': '米', 'sku': 'abc', 'filename': 'front.jpg', 'imageUrl': {'assetHash': digest}}],
                   'nodes': [{'id': 'n', 'type': 'product', 'productId': 'p', 'name': '米'}]}
        db = archives.connect()
        with db:
            db.execute('INSERT INTO assets VALUES(?,?,?)', (digest, 'image/png', b'png'))
            db.execute("INSERT INTO versions(id,campaign_id,sequence,revision,name,created_at,digest,snapshot) VALUES('v1','c1',1,1,'x','2026-12-01','d',?)",
                       (json.dumps(project),))
        db.close()
        with zipfile.ZipFile(io.BytesIO(deliverables.images_zip('c1'))) as archive:
            self.assertEqual(archive.namelist(), ['01_front.png'])
        with patch.object(deliverables, 'lookup_items', return_value={'1': {'code': 'ABC', 'name': '', 'barcodes': ['001234']}}):
            sheet = load_workbook(io.BytesIO(deliverables.final_excel('c1', {}))).active
        self.assertEqual((sheet['E2'].value, sheet['F2'].value), ('001234', 'front.png'))


class PriceBatchRetryTests(IsolatedAuthTest):
    def test_the_same_upload_retried_with_its_key_makes_one_batch(self):
        buyer, _ = login('buyer')
        login('designer')
        data = price_sheet([price_row(1, '酒', 'WI-1', '紅酒 750ml', 98, 79, 1)])
        headers = {'Idempotency-Key': 'retry-key-0001'}
        first = buyer.post('/api/workflow?filename=改價表.xlsx', content=data, headers=headers)
        again = buyer.post('/api/workflow?filename=改價表.xlsx', content=data, headers=headers)
        self.assertEqual((first.status_code, again.status_code), (200, 200))
        self.assertEqual(again.json()['batch'], first.json()['batch'])
        other = buyer.post('/api/workflow?filename=改價表.xlsx', content=data, headers={'Idempotency-Key': 'retry-key-0002'})
        self.assertNotEqual(other.json()['batch'], first.json()['batch'])


class CalendarRowTests(IsolatedAuthTest):
    def parse(self, edit):
        from backend.promo_calendar import parse
        book = load_workbook(io.BytesIO(calendar_xlsx()))
        edit(book.active)
        out = io.BytesIO()
        book.save(out)
        return parse(out.getvalue(), today=date(2026, 12, 3))

    def test_a_start_date_typed_as_text_still_imports_and_bad_text_is_listed(self):
        result = self.parse(lambda ws: ws.cell(5, 4, '2027-01-08'))
        self.assertEqual([(a['kind'], a['start']) for a in result['activities']],
                         [('big', '2027-01-08'), ('fv', '2027-01-08'), ('small', '2027-01-08')])
        bad = self.parse(lambda ws: ws.cell(5, 4, '1月8日'))
        self.assertEqual(bad['activities'], [])
        self.assertIn(5, [s['row'] for s in bad['skipped']])

    def test_an_invalid_first_row_does_not_block_a_valid_duplicate(self):
        def edit(ws):
            ws.append([c.value for c in ws[5]])
            ws.cell(5, 11).value = None                   # 第一行缺交表日期（小周「跟大周」亦因此沒有）
        result = self.parse(edit)
        self.assertEqual([a['kind'] for a in result['activities']], ['big', 'fv', 'small'])
        self.assertFalse([s for s in result['skipped'] if '重複' in s['reason']])

    def test_week_as_the_first_column_has_no_holiday_column(self):
        result = self.parse(lambda ws: ws.delete_cols(1, 2))
        self.assertEqual(len(result['activities']), 3)
        self.assertFalse([a for a in result['activities'] if '節日' in a['note']])


class DeriveRoundTwoTests(A3PaperBase):
    def derive(self, campaign_id=None):
        products = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        return self.buyer.post(f'/api/workflow/{campaign_id or self.cid}/derive', json={'nodeIds': [products[0]['id']], 'theme': 'value'})

    def codeless_pair(self):
        image = self.data['project']['products'][0]['imageUrl']
        node = {'type': 'product', 'id': 'pair', 'productId': 'p101', 'name': '雙拼', 'price': '30', 'quantity': 1, 'x': 40, 'y': 200, 'w': 240, 'h': 300,
                'pictures': [{'id': 'a', 'productId': 'p101'}, {'id': 'b', 'productId': 'p202'}]}
        self.data['project'].update(nodes=[node], products=[{'id': f'p{i}', 'name': '雙拼', 'externalId': i, 'imageUrl': image} for i in ('101', '202')])
        return image

    def test_a_swapped_second_picture_without_codes_is_caught(self):
        image = self.codeless_pair()
        self.save(); self.lock()
        new = self.derive().json()['campaign_id']
        project = workflow.latest_project(new)
        node = project['nodes'][0]
        swapped = {**project, 'revision': 2, 'archiveCampaignId': new,
                   'products': [*project['products'], {'id': 'p303', 'name': '雙拼', 'externalId': '303', 'imageUrl': image}],
                   'nodes': [{**node, 'pictures': [node['pictures'][0], {'id': 'b', 'productId': 'p303'}]}]}
        self.assertEqual(self.save({**self.data, 'campaignId': new, 'project': swapped}).status_code, 200)
        self.assertTrue(workflow.sheet_mismatch(new))
        self.designer.post(f'/api/workflow/{new}/action', json={'action': 'claim'})
        self.assertEqual(self.designer.post(f'/api/workflow/{new}/action', json={'action': 'confirm_round'}).status_code, 409)

    def test_an_unchanged_codeless_pair_still_passes_layout(self):
        self.codeless_pair()
        self.save(); self.lock()
        new = self.derive().json()['campaign_id']
        self.assertEqual(workflow.sheet_mismatch(new), [])

    def test_a_corrected_item_id_derives_a_new_a3(self):
        self.codeless_pair()
        self.save(); self.lock()
        first = self.derive().json()
        db = archives.connect()
        with db:
            row = db.execute('SELECT id, snapshot FROM versions WHERE campaign_id=?', (self.cid,)).fetchone()
            snapshot = json.loads(row['snapshot'])
            snapshot['products'][0]['externalId'] = '909'        # 只更正 Item_ID，圖片相同
            db.execute('UPDATE versions SET snapshot=? WHERE id=?', (json.dumps(snapshot), row['id']))
        db.close()
        again = self.derive().json()
        self.assertNotEqual(again['campaign_id'], first['campaign_id'])
        self.assertFalse(again.get('existing'))

    def test_an_a3_task_cannot_derive_and_auto_locked_tasks_hide_the_entry(self):
        set_row(self.cid, material='member')
        self.save(); self.lock()
        self.assertFalse(self.buyer.get(f'/api/workflow/{self.cid}').json()['mayDerive'])
        refused = self.derive()
        self.assertEqual(refused.status_code, 409)
        self.assertIn('A2', refused.json()['detail'])

    def test_auto_locked_tasks_hide_the_entry_and_reviewed_ones_show_it(self):
        self.save()
        set_row(self.cid, status='in_design', lock_at='2000-01-01T00:00:00+00:00')
        workflow.enforce_deadlines()
        self.assertFalse(self.buyer.get(f'/api/workflow/{self.cid}').json()['mayDerive'])

    def test_reviewed_a2_shows_the_entry_and_the_a3_drops_the_custom_background(self):
        self.data['project']['retailBackground'] = self.data['project']['products'][0]['imageUrl']
        self.save(); self.lock()
        self.assertTrue(self.buyer.get(f'/api/workflow/{self.cid}').json()['mayDerive'])
        new = self.derive().json()['campaign_id']
        self.assertNotIn('retailBackground', workflow.latest_project(new))


class CaseInsensitiveSheetTests(IsolatedAuthTest):
    def test_a_lower_case_sheet_code_matches_the_pos_spelling(self):
        project = {'products': [{'id': 'p', 'sku': 'ABC'}], 'campaign': {},
                   'nodes': [{'type': 'product', 'id': 'n', 'productId': 'p', 'name': '米', 'sku': 'ABC', 'price': '10', 'quantity': 1}]}
        rows = [{'sku': 'abc', 'code': 'abc', 'name': '米', 'price': '10', 'quantity': 1}]
        matched, _ = workflow.match_sheet_rows(project, rows)
        self.assertEqual(matched[0]['id'], 'n')
        with patch.object(workflow, 'parse_campaign', return_value={'rows': rows, 'columns': ['sku', 'name', 'price', 'quantity']}):
            db = workflow.connect()
            with db:
                db.execute("INSERT INTO workflow_sheets VALUES('c','s.csv','csv',x'00','u','t')")
            self.assertEqual(workflow.sheet_mismatch('c', project, db), [])
            db.close()


class PriceBatchRoundTwoTests(IsolatedAuthTest):
    def setUp(self):
        super().setUp()
        from backend.test_price_sheet import ROWS
        self.buyer, _ = login('buyer')
        self.designer, _ = login('designer')
        self.rows = ROWS

    def draft(self):
        return self.buyer.post('/api/workflow/check?filename=x.xlsx', content=price_sheet(self.rows)).json()['batch']

    def activity(self, start, end):
        return self.designer.post('/api/activities', json={'name': '活動', 'start': start, 'end': end, 'materials': ['value']}).json()

    def test_an_activity_outside_the_promotion_period_is_refused(self):
        batch, late = self.draft(), self.activity('2027-01-01', '2027-01-31')
        refused = self.buyer.post(f"/api/price-batches/{batch['id']}/confirm", json={'plan': batch['plan'], 'base': batch['updated_at'], 'activity': late['id']})
        self.assertEqual(refused.status_code, 422)
        self.assertIn('不重疊', refused.json()['detail'])
        from backend.test_workflow import SHEET
        self.assertEqual(self.buyer.post(f"/api/workflow?filename=s.csv&activity={late['id']}", content=SHEET).status_code, 422)

    def test_the_chosen_activity_is_kept_on_the_batch_and_a_retry_returns_the_tasks(self):
        batch, chosen = self.draft(), self.activity('2026-11-27', '2026-12-03')
        body = {'plan': batch['plan'], 'base': batch['updated_at'], 'activity': chosen['id']}
        done = self.buyer.post(f"/api/price-batches/{batch['id']}/confirm", json=body).json()
        self.assertEqual(done['activity_id'], chosen['id'])
        again = self.buyer.post(f"/api/price-batches/{batch['id']}/confirm", json=body)
        self.assertEqual(again.status_code, 200)
        self.assertEqual(([c['code'] for c in again.json()['created']], again.json()['existing']), ([c['code'] for c in done['created']], True))
        changed = {**body, 'plan': {**batch['plan'], 'posters': batch['plan']['posters'][:1]}}
        self.assertEqual(self.buyer.post(f"/api/price-batches/{batch['id']}/confirm", json=changed).status_code, 409)

    def test_status_draft_lists_only_drafts(self):
        draft = self.draft()
        pending = self.buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(self.rows)).json()['batch']
        self.assertEqual([b['id'] for b in self.designer.get('/api/price-batches?status=draft').json()], [draft['id']])
        self.assertEqual([b['id'] for b in self.designer.get('/api/price-batches?status=pending').json()], [pending])

    def test_a_material_chosen_by_a_pending_batch_cannot_be_deleted(self):
        from backend import price_batches
        module = self.designer.post('/api/materials', json={'name': '棟位紙', 'widthMm': 297, 'heightMm': 420, 'dpi': 150, 'rows': [3, 3],
                                                            'heights': [1, 1], 'bg': '#ffffff'}).json()
        pending = self.buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(self.rows)).json()['batch']
        db = price_batches.connect()
        with db:
            plan = json.loads(db.execute('SELECT plan FROM price_batches WHERE id=?', (pending,)).fetchone()['plan'])
            plan['posters'][0]['material'] = f"module:{module['id']}"
            db.execute('UPDATE price_batches SET plan=? WHERE id=?', (json.dumps(plan), pending))
        db.close()
        refused = self.designer.delete(f"/api/materials/{module['id']}")
        self.assertEqual(refused.status_code, 409)
        self.assertIn('改價表', refused.json()['detail'])


class CalendarDaysTests(IsolatedAuthTest):
    def parse(self, value):
        from backend.promo_calendar import parse
        book = load_workbook(io.BytesIO(calendar_xlsx()))
        book.active.cell(5, 6).value = value
        out = io.BytesIO()
        book.save(out)
        return parse(out.getvalue(), today=date(2026, 12, 3))

    def test_days_written_as_text_are_read_and_fractions_are_reported(self):
        self.assertEqual([(a['kind'], a['end']) for a in self.parse('14')['activities']],
                         [('big', '2027-01-21'), ('fv', '2027-01-21'), ('small', '2027-01-14')])
        bad = self.parse(14.9)
        self.assertEqual([a['kind'] for a in bad['activities']], ['small'])
        self.assertIn('不是正整數', ' '.join(s['reason'] for s in bad['skipped'] if s['row'] == 5))


class RoundThreeTests(IsolatedAuthTest):
    def test_a_calendar_deadline_after_the_promotion_is_listed_not_imported(self):
        def edit(ws):
            ws.cell(5, 11).value = __import__('datetime').datetime(2027, 2, 19)   # 大周交表日期晚於 2027-01-21 結束
        result = CalendarRowTests.parse(self, edit)
        self.assertEqual([a['kind'] for a in result['activities']], [])
        self.assertTrue(all('晚於推廣結束日期' in s['reason'] for s in result['skipped'] if s['row'] == 5))
        designer, _ = login('designer')
        late = designer.post('/api/activities', json={'name': 'x', 'start': '2027-01-08', 'end': '2027-01-21', 'deadline': '2027-02-19', 'materials': ['value']})
        self.assertEqual(late.status_code, 422)

    def test_a_pending_batch_of_a_closed_activity_can_still_be_confirmed(self):
        from backend.test_price_sheet import ROWS
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        activity = designer.post('/api/activities', json={'name': '活動', 'start': '2026-11-27', 'end': '2026-12-03', 'materials': ['value']}).json()
        batch = buyer.post(f"/api/workflow?filename=改價表.xlsx&activity={activity['id']}", content=price_sheet(ROWS)).json()['batch']
        self.assertEqual(designer.post('/api/activities/delete', json={'ids': [activity['id']]}).json()['closed'], 1)
        done = designer.post(f'/api/price-batches/{batch}/confirm', json={})
        self.assertEqual(done.status_code, 200, done.text)
        self.assertEqual(done.json()['activity_id'], activity['id'])
        other = designer.post('/api/activities', json={'name': '另一個', 'start': '2026-11-27', 'end': '2026-12-03', 'materials': ['value']}).json()
        designer.post('/api/activities/delete', json={'ids': [other['id']]})
        draft = buyer.post('/api/workflow/check?filename=x.xlsx', content=price_sheet(ROWS)).json()['batch']
        refused = buyer.post(f"/api/price-batches/{draft['id']}/confirm", json={'plan': draft['plan'], 'base': draft['updated_at'], 'activity': other['id']})
        self.assertEqual(refused.status_code, 422)                                   # 不是原本所屬的活動：已結束仍不可選

    def test_the_send_back_reply_reports_whether_mail_was_queued(self):
        from backend import notify
        from backend.test_workflow import SHEET
        buyer, _ = login('buyer')
        cid = buyer.post('/api/workflow?filename=s.csv', content=SHEET).json()['campaign_id']
        with patch.object(notify, 'configured', return_value=False):
            self.assertEqual(workflow.announce_send_back(cid, 1, '改價', [])['error'], '未設定電郵（SMTP），沒有發送通知')
        with patch.object(notify, 'configured', return_value=True), patch.object(notify, 'send', return_value=False), \
                patch.object(workflow, 'buyer_emails', return_value=[{'email': 'a@x.com'}]):
            self.assertIn('另行通知', workflow.announce_send_back(cid, 1, '改價', ['a@x.com'])['error'])
        with patch.object(notify, 'configured', return_value=True), patch.object(notify, 'send', return_value=True), \
                patch.object(workflow, 'buyer_emails', return_value=[{'email': 'a@x.com'}]):
            self.assertEqual(workflow.announce_send_back(cid, 1, '改價', ['A@x.com']), {'queued': 1, 'error': None})


class RoundFourTests(A3PaperBase):
    def derive(self):
        products = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        return self.buyer.post(f'/api/workflow/{self.cid}/derive', json={'nodeIds': [products[0]['id']], 'theme': 'value'})

    def test_a_replaced_picture_with_the_same_item_id_is_caught_on_the_a3(self):
        from backend.test_archives import image_data
        image = self.data['project']['products'][0]['imageUrl']
        node = {'type': 'product', 'id': 'rice', 'productId': 'p101', 'name': '米', 'price': '30', 'quantity': 1, 'x': 40, 'y': 200, 'w': 240, 'h': 300,
                'pictures': [{'id': 'pic', 'productId': 'p101'}]}
        self.data['project'].update(nodes=[node], products=[{'id': 'p101', 'name': '米', 'externalId': '101', 'imageUrl': image}])
        self.save(); self.lock()
        new = self.derive().json()['campaign_id']
        project = workflow.latest_project(new)
        self.assertEqual(workflow.sheet_mismatch(new), [])
        swapped = {**project, 'revision': 2, 'archiveCampaignId': new,
                   'products': [{**project['products'][0], 'imageUrl': image_data((30, 30), 'blue')[0]}]}   # 同一 Item_ID，換了實際圖片
        self.assertEqual(self.save({**self.data, 'campaignId': new, 'project': swapped}).status_code, 200)
        self.assertIn('換了圖片', ' '.join(workflow.sheet_mismatch(new)))
        self.designer.post(f'/api/workflow/{new}/action', json={'action': 'claim'})
        self.assertEqual(self.designer.post(f'/api/workflow/{new}/action', json={'action': 'confirm_round'}).status_code, 409)

    def test_the_generated_a3_sheet_passes_its_own_check(self):
        from backend.campaigns import check_campaign
        image = self.data['project']['products'][0]['imageUrl']
        node = {'type': 'product', 'id': 'pair', 'productId': 'p101', 'name': '雙拼', 'price': '30', 'quantity': 1, 'x': 40, 'y': 200, 'w': 240, 'h': 300,
                'pictures': [{'id': 'a', 'productId': 'p101'}, {'id': 'b', 'productId': 'p202'}]}
        self.data['project'].update(nodes=[node], products=[{'id': f'p{i}', 'name': '雙拼', 'externalId': i, 'imageUrl': image} for i in ('101', '202')])
        self.save(); self.lock()
        new = self.derive().json()['campaign_id']
        sheet = self.designer.get(f'/api/workflow/{new}/sheet').content
        result = check_campaign(sheet, 'csv', 30)
        self.assertTrue(result['ok'], result['issues'])
        self.assertIn('productid2', [i['field'] for i in result['issues'] if i['level'] == 'warning'])

    def test_a_module_from_another_activity_is_refused(self):
        from backend.materials import activity_choice
        from fastapi import HTTPException
        module = self.designer.post('/api/materials', json={'name': '棟位紙', 'widthMm': 297, 'heightMm': 420, 'dpi': 150, 'rows': [3, 3],
                                                            'heights': [1, 1], 'bg': '#ffffff'}).json()
        a = self.designer.post('/api/activities', json={'name': 'A', 'start': '2026-11-20', 'end': '2026-11-30', 'materials': ['value', f"module:{module['id']}"]}).json()
        b = self.designer.post('/api/activities', json={'name': 'B', 'start': '2026-11-20', 'end': '2026-11-30', 'materials': ['value']}).json()
        self.assertEqual(activity_choice(a['id'], f"module:{module['id']}")[1], f"module:{module['id']}")
        self.assertEqual(activity_choice(b['id'], 'frozen')[1], 'frozen')                           # 內置版式不限
        with self.assertRaises(HTTPException):
            activity_choice(b['id'], f"module:{module['id']}")

    def test_renaming_a_pdf_template_keeps_its_page(self):
        import fitz
        doc = fitz.open(); doc.new_page(width=200, height=280); doc.new_page(width=200, height=280); pdf = doc.tobytes(); doc.close()
        made = self.designer.post('/api/materials/template?name=聖誕&page=2&filename=x.pdf', content=pdf).json()
        renamed = self.designer.post(f"/api/materials/template?name=聖誕 v2&id={made['id']}").json()
        self.assertEqual((renamed['name'], renamed['page']), ('聖誕 v2', 2))
        moved = self.designer.post(f"/api/materials/template?name=聖誕 v2&id={made['id']}&page=1").json()
        self.assertEqual(moved['page'], 1)


class DerivedApprovalTests(A3PaperBase):
    def setUp(self):
        super().setUp()
        from backend.test_archives import image_data
        source = self.data['project']
        source['products'][0]['externalId'] = '101'
        source['products'].append({'id': 'beans', 'externalId': '202', 'name': '豆', 'imageUrl': image_data(color='blue')[0]})
        source['nodes'][0].update(sku='R1', groupCodes=['R1', 'B2'], pictures=[
            {'id': code, 'code': code, 'productId': product, 'x': x, 'y': 0, 'w': .5, 'h': 1}
            for code, product, x in [('R1', 'rice', 0), ('B2', 'beans', .5)]])
        self.lock()
        r = self.buyer.post(f'/api/workflow/{self.cid}/derive', json={'theme': 'value', 'nodeIds': ['node']})
        self.child = r.json()['campaign_id']
        self.url = f'/api/workflow/{self.child}'
        self.layout = workflow.latest_project(self.child)
        self.layout.pop('pendingTheme')
        self.layout.update(template='retail', retailTheme='value')

    def save_child(self):
        self.layout['revision'] += 1
        r = self.save({**self.data, 'campaignId': self.child, 'project': self.layout})
        self.assertEqual(r.status_code, 200, r.text)

    def confirm(self, client, action):
        return client.post(self.url + '/action', json={'action': action, 'acknowledge': True})

    def swap(self):
        rice, beans = self.layout['products']
        rice['imageUrl'], beans['imageUrl'] = beans['imageUrl'], rice['imageUrl']

    def test_swap_is_refused_at_all_gates_including_already_approved_tasks(self):
        self.swap()
        self.save_child()
        response = self.confirm(self.designer, 'confirm_round')
        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn('互換', response.text)
        self.assertEqual(self.confirm(self.designer, 'submit_review').status_code, 410)   # 舊流程入口已停用
        set_row(self.child, lock_at='2001-01-01T00:00:00+00:00')
        self.assertNotIn(self.child, workflow.enforce_deadlines())
        set_row(self.child, status='final_review')
        self.assertEqual(self.confirm(self.boss, 'final_approve').status_code, 409)
        set_row(self.child, status='approved')
        self.assertEqual(self.designer.get(self.url + '/print').status_code, 409)

    def test_legacy_baseline_can_be_restored_without_accepting_swapped_images(self):
        self.swap()
        self.save_child()
        db = workflow.connect()
        try:
            old = [k[-1] for k in workflow.derive_record(self.layout)]
            for record in (None, json.dumps(old)):
                set_row(self.child, derive_images=record)
                self.assertIn('互換', ' '.join(workflow.sheet_mismatch(self.child)))
                saved = db.execute('SELECT derive_images FROM workflow WHERE campaign_id=?', (self.child,)).fetchone()
                self.assertTrue(all(len(k) == 5 for k in json.loads(saved[0])))
        finally:
            db.close()
        self.swap()
        self.layout['nodes'][0]['pictures'].reverse()
        self.save_child()
        self.assertEqual(self.confirm(self.designer, 'confirm_round').status_code, 200)

    def test_legacy_task_without_original_parent_snapshot_stays_blocked(self):
        self.save_child()
        set_row(self.child, derive_images=None, created_at='2000-01-01T00:00:00+00:00')
        r = self.confirm(self.designer, 'confirm_round')
        self.assertEqual(r.status_code, 409)
        self.assertIn('無法還原', r.text)

    def test_wrong_layout_is_blocked_and_correct_layout_prints_on_a3(self):
        import fitz
        from PIL import Image
        self.layout['retailTheme'] = 'a2'
        self.save_child()
        self.assertIn('A3 任務須用 A3 版式', self.confirm(self.designer, 'confirm_round').text)
        from backend.test_archives import image_data
        self.layout['retailTheme'] = 'value'
        page, poster = self.layout['page'], self.data['poster']
        self.layout['page'] = {'width': 438, 'height': 617, 'unit': 'mm', 'dpi': 72}
        self.data['poster'] = image_data(archives.page_dimensions(self.layout))[0]
        self.save_child()
        refused = self.confirm(self.designer, 'confirm_round')
        self.assertEqual(refused.status_code, 409)
        self.assertIn('438 × 617', refused.text)
        self.layout['page'], self.data['poster'] = page, poster
        self.save_child()
        self.assertEqual(self.confirm(self.designer, 'confirm_round').status_code, 200)
        self.assertEqual(self.confirm(self.boss, 'final_approve').status_code, 200)
        for paper, expected in [('', (297, 420)), ('a4', (210, 297))]:
            r = self.designer.get(self.url + '/print', params={'format': 'pdf', 'paper': paper})
            self.assertEqual(r.status_code, 200, r.text[:80] if r.status_code != 200 else '')
            with fitz.open(stream=r.content, filetype='pdf') as doc:
                for points, mm in zip(doc[0].rect.br, expected):
                    self.assertAlmostEqual(points * 25.4 / 72, mm, places=2)
        with Image.open(io.BytesIO(self.designer.get(self.url + '/print').content)) as png:
            for pixels, dpi, mm in zip(png.size, png.info['dpi'], (297, 420)):
                self.assertAlmostEqual(pixels * 25.4 / dpi, mm, places=1)


class PurgedBatchTests(IsolatedAuthTest):
    def test_an_activity_leaves_processing_once_its_batch_tasks_are_purged(self):
        from backend import materials, price_batches
        from backend.test_price_sheet import ROWS
        from backend.test_support import authenticated_client
        from backend.app import app
        admin = authenticated_client(app)
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        activity = designer.post('/api/activities', json={'name': 'CNY', 'start': '2026-11-27', 'end': '2026-12-03', 'materials': ['value']}).json()
        batch = buyer.post(f"/api/workflow?filename=改價表.xlsx&activity={activity['id']}", content=price_sheet(ROWS)).json()['batch']
        done = designer.post(f'/api/price-batches/{batch}/confirm', json={}).json()
        self.assertEqual([a['id'] for a in materials.processing_activities()], [activity['id']])
        # 升級前已刪除任務、留下的改價表：「處理中」不再列出
        db = workflow.connect()
        with db:
            db.execute('DELETE FROM workflow')
        db.close()
        self.assertEqual(materials.processing_activities(), [])
        # 經管理員刪除：改價表一併清走
        purged = admin.post('/api/workflow/purge', json={'ids': [c['campaign_id'] for c in done['created']]}).json()
        self.assertEqual(purged['batches'], 1)
        db = price_batches.connect()
        self.assertIsNone(db.execute('SELECT 1 FROM price_batches WHERE id=?', (batch,)).fetchone())
        db.close()


class BatchLinkTests(IsolatedAuthTest):
    def test_tasks_record_the_price_sheet_that_created_them(self):
        from backend import price_batches
        from backend.test_price_sheet import ROWS
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        batch = buyer.post('/api/workflow?filename=改價表.xlsx', content=price_sheet(ROWS)).json()['batch']
        created = designer.post(f'/api/price-batches/{batch}/confirm', json={}).json()['created']
        db = workflow.connect()
        try:
            self.assertEqual({r['batch_id'] for r in db.execute('SELECT batch_id FROM workflow')}, {batch})
            self.assertTrue(all(price_batches.confirmed_poster(db, c['campaign_id']) for c in created))
            with db:                                                  # 升級前建立、沒有 batch_id 的任務：仍按改價表的任務清單找到
                db.execute('UPDATE workflow SET batch_id=NULL')
            self.assertTrue(all(price_batches.confirmed_poster(db, c['campaign_id']) for c in created))
        finally:
            db.close()
