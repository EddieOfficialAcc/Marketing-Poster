import io
import base64

from backend.test_support import IsolatedAuthTest
from backend.test_workflow import login, SHEET


def within(activity):
    """推廣期與海報活動相同的活動表（活動與活動表的日期須重疊）。"""
    return SHEET.replace(b'2026-11-20', activity['start'].encode()).replace(b'2026-11-30', activity['end'].encode())

PNG = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'0' * 20).decode()


class MaterialTests(IsolatedAuthTest):
    def test_marketing_sets_up_modules_and_activities_then_purchasing_submits_per_material(self):
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        body = {'name': '棟位紙', 'widthMm': 600, 'heightMm': 900, 'dpi': 150, 'rows': [2, 3], 'heights': [1.2, 1], 'bg': '#ff0000', 'header': PNG}
        self.assertEqual(buyer.post('/api/materials', json=body).status_code, 403)
        module = designer.post('/api/materials', json=body).json()
        self.assertEqual((module['name'], module['rows'], module['header']), ('棟位紙', [2, 3], PNG))
        self.assertEqual(designer.post('/api/materials', json={**body, 'rows': [9]}).status_code, 422)
        self.assertEqual(designer.post('/api/materials', json={**body, 'widthMm': 3000, 'heightMm': 3000, 'dpi': 300}).status_code, 422)
        kept = designer.put(f"/api/materials/{module['id']}", json={**body, 'name': '棟位紙 v2', 'header': None}).json()
        self.assertEqual((kept['name'], kept['header']), ('棟位紙 v2', PNG))           # 沒有提供橫幅＝保留
        listed = buyer.get('/api/materials').json()
        self.assertEqual([m['hasHeader'] for m in listed['modules']], [True])
        activity = designer.post('/api/activities', json={'name': '12月友好BUY', 'start': '2026-12-01', 'end': '2026-12-31',
                                                          'materials': ['a2', 'value', f"module:{module['id']}"]}).json()
        self.assertEqual([m['name'] for m in activity['materials']], ['A2 海報 · 18 件', 'A3 至優價 · 3/3/4', '棟位紙 v2'])
        self.assertEqual(designer.delete(f"/api/materials/{module['id']}").status_code, 409)   # 活動仍在使用
        self.assertEqual(buyer.post(f"/api/workflow?filename=s.csv&activity={activity['id']}&material=module:nope", content=within(activity)).status_code, 422)
        other = buyer.post(f"/api/workflow?filename=s.csv&activity={activity['id']}&material=frozen", content=within(activity)).json()['campaign_id']
        self.assertEqual(designer.get(f'/api/workflow/{other}').json()['material'], 'frozen')     # 活動清單以外的版式亦可用
        auto = buyer.post(f"/api/workflow?filename=s.csv&activity={activity['id']}&due=2030-01-01", content=within(activity)).json()['campaign_id']
        item = designer.get(f'/api/workflow/{auto}').json()
        self.assertEqual((item['material'], item['activity_label']), (None, '12月友好BUY · 自動版式'))
        # 日期跟活動：2026-12-01 開始 → 審批截止 11-24（開始前 7 日）、希望完成 11-21；採購填的日期不採用
        self.assertEqual((item['due_date'], item['lock_at'][:10]), ('2026-11-21', '2026-11-24'))
        cid = buyer.post(f"/api/workflow?filename=s.csv&activity={activity['id']}&material=module:{module['id']}", content=within(activity)).json()['campaign_id']
        item = designer.get(f'/api/workflow/{cid}').json()
        self.assertEqual((item['material'], item['activity_label']), (f"module:{module['id']}", '12月友好BUY · 棟位紙 v2'))

    def test_activity_is_not_done_while_a_price_sheet_awaits_allocation(self):
        from backend import materials, price_batches, workflow
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        activity = designer.post('/api/activities', json={'name': '1月友好BUY', 'start': '2027-01-01', 'end': '2027-01-31', 'materials': ['a2']}).json()
        cid = buyer.post(f"/api/workflow?filename=s.csv&activity={activity['id']}&material=a2", content=within(activity)).json()['campaign_id']
        db = price_batches.connect()
        with db:
            db.execute("UPDATE workflow SET status='approved' WHERE campaign_id=?", (cid,))
            db.execute("INSERT INTO price_batches(id,filename,status,created_by,created_by_name,created_at,updated_at,activity_id,options,slots,plan,skipped) "
                       "VALUES('b1','改價表.xlsx','pending','buyer','陳採購',?,?,?,'{}','[]','[]','[]')", (workflow.now(), workflow.now(), activity['id']))
        db.close()
        [a] = materials.processing_activities()
        self.assertEqual(([t['status'] for t in a['tasks']], [b['status'] for b in a['batches']], a['done']), (['approved'], ['pending'], False))
        db = price_batches.connect()
        with db:
            db.execute("UPDATE price_batches SET status='confirmed'")
        db.close()
        self.assertTrue(materials.processing_activities()[0]['done'])               # 改價表已分配完、海報全部批核

    def test_a_material_can_be_chosen_without_an_activity(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        cid = buyer.post('/api/workflow?filename=s.csv&material=a2', content=SHEET).json()['campaign_id']
        item = designer.get(f'/api/workflow/{cid}').json()
        self.assertEqual((item['material'], item['activity_id'], item['activity_label']), ('a2', None, 'A2 海報 · 18 件'))
        self.assertEqual(buyer.post('/api/workflow?filename=s.csv&material=module:nope', content=SHEET).status_code, 422)
        auto = buyer.post('/api/workflow?filename=s.csv', content=SHEET).json()['campaign_id']
        self.assertIsNone(designer.get(f'/api/workflow/{auto}').json()['material'])


def calendar_xlsx():
    """與 2027 推廣週期日曆相同的表頭；一個大周（含 FoodVille）、一個沒有交表日期的小周、一個交表日期已過的大周。"""
    import io
    from datetime import datetime
    from openpyxl import Workbook
    book = Workbook()
    ws = book.active
    ws.title = '2027'
    ws.append(['Promotion Cycle Calendar 推廣週期日曆 2027'])
    ws.append([])
    ws.append([None, None, '周次', '開始日期', '結束日期', '推廣\n日數', '恆常推廣', '主題推廣 + 額外Poster ', 'FoodVille\n主題推廣',
               'FoodVille\n額外 End 架 ', 'Poster 產品名單\n交至市場部', '推廣\n日數', '周期', 'Poster 產品名單\n交至市場部', '周期',
               'Poster 產品名單\n交至市場部'])
    ws.append([None, '1/1: 元旦', 52, datetime(2026, 12, 25), datetime(2026, 12, 31), 14, 23, 'Happy New Year', '超抵價 TBC', None,
               datetime(2026, 11, 20), 7, 23, datetime(2026, 11, 27)])
    ws.append([None, None, 2, datetime(2027, 1, 8), datetime(2027, 1, 14), 14, 1, 'CNY 1', 'CNY 1', 'CNY 1',
               datetime(2026, 12, 4), 7, 1, '跟大周', 'TVC 1月-1', datetime(2026, 12, 4)])
    ws.append([None, None, 3, datetime(2027, 1, 15), datetime(2027, 1, 21), None, None, None, None, None, None, 7, 1, None])
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


class CalendarTests(IsolatedAuthTest):
    def test_a_duplicated_week_row_is_skipped_in_preview_and_import(self):
        from datetime import date
        from unittest.mock import patch
        from openpyxl import load_workbook
        from backend import materials
        book = load_workbook(io.BytesIO(calendar_xlsx()))
        book.active.append([c.value for c in book.active[5]])                      # 第 2 周整行重複
        out = io.BytesIO()
        book.save(out)
        designer, _ = login('designer')
        parse = materials.promo_calendar.parse
        with patch.object(materials.promo_calendar, 'parse', lambda data, sheet=None, _=None: parse(data, sheet, date(2026, 12, 3))):
            preview = designer.post('/api/activities/calendar?dry_run=true', content=out.getvalue()).json()
            self.assertEqual([(a['kind'], a['exists']) for a in preview['activities']], [('big', False), ('fv', False), ('small', False)])
            self.assertEqual([s['reason'] for s in preview['skipped'] if s['row'] == 7], ['與第 5 行重複（同一開始日期及種類）'] * 3)
            done = designer.post('/api/activities/calendar', content=out.getvalue())
            self.assertEqual(done.status_code, 200)
            self.assertEqual((done.json()['created'], len(designer.get('/api/activities').json())), (3, 3))

    def test_calendar_rows_become_activities_with_purchasing_deadlines(self):
        from datetime import date
        from backend.promo_calendar import parse
        result = parse(calendar_xlsx(), today=date(2026, 12, 3))
        self.assertEqual([(a['kind'], a['start'], a['end'], a['deadline']) for a in result['activities']],
                         [('big', '2027-01-08', '2027-01-21', '2026-12-04'), ('fv', '2027-01-08', '2027-01-21', '2026-12-04'),
                          ('small', '2027-01-08', '2027-01-14', '2026-12-04')])     # 小周「跟大周」用大周交表日期；TVC 不建立
        self.assertEqual(result['activities'][0]['name'], '1/8 恆常推廣 Cycle 1 · CNY 1')
        self.assertEqual(result['activities'][1]['materials'], ['value', 'wine', 'frozen'])
        self.assertEqual([s['reason'] for s in result['skipped']],
                         ['交表日期 2026-11-20 已過', '交表日期 2026-11-20 已過', '交表日期 2026-11-27 已過', '沒有「Poster 產品名單交至市場部」日期'])

    def test_marketing_imports_the_calendar_and_purchasing_sees_what_to_submit(self):
        from datetime import date
        from unittest.mock import patch
        from backend import materials
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        today = date(2026, 12, 3)
        parse = materials.promo_calendar.parse
        with patch.object(materials.promo_calendar, 'parse', lambda data, sheet=None, _=None: parse(data, sheet, today)), \
                patch.object(materials, 'date', type('D', (date,), {'today': staticmethod(lambda: today)})):
            viewer, _ = login('store')
            self.assertEqual(viewer.post('/api/activities/calendar', content=calendar_xlsx()).status_code, 403)
            self.assertEqual(len(buyer.post('/api/activities/calendar?dry_run=true', content=calendar_xlsx()).json()['activities']), 3)  # 採購亦可上傳
            preview = designer.post('/api/activities/calendar?dry_run=true', content=calendar_xlsx()).json()
            self.assertEqual((len(preview['activities']), designer.get('/api/activities').json()), (3, []))   # 預覽不建立
            done = designer.post('/api/activities/calendar', content=calendar_xlsx()).json()
            self.assertEqual((done['created'], done['updated']), (3, 0))
            big = next(a for a in designer.get('/api/activities').json() if a['kind'] == 'big')
            designer.put(f"/api/activities/{big['id']}", json={'name': big['name'], 'start': big['start'], 'end': big['end'],
                                                               'deadline': big['deadline'], 'materials': ['value']})
            again = designer.post('/api/activities/calendar', content=calendar_xlsx()).json()
            self.assertEqual((again['created'], again['updated']), (0, 3))       # 重新匯入不重複
            listed = designer.get('/api/activities').json()
            self.assertEqual(len(listed), 3)
            self.assertEqual(next(a for a in listed if a['id'] == big['id'])['materials'], [{'id': 'value', 'name': 'A3 至優價 · 3/3/4'}])
            due = buyer.get('/api/activities/due').json()
            self.assertEqual([(a['kind'], a['daysLeft']) for a in due], [('big', 1), ('fv', 1), ('small', 1)])
            buyer.post(f"/api/workflow?filename=s.csv&activity={big['id']}&material=value", content=within(big)).raise_for_status()
            self.assertNotIn(big['id'], [a['id'] for a in buyer.get('/api/activities/due').json()])   # 已提交＝不再提醒
            processing = buyer.get('/api/activities/processing').json()                                # 已提交的活動在「處理中」，不會消失
            self.assertEqual([p['id'] for p in processing], [big['id']])
            self.assertEqual([(t['status'], t['statusName']) for t in processing[0]['tasks']], [('submitted', '待製作')])
            sent = []
            with patch.object(materials.notify, 'configured', lambda: True), patch.object(materials.notify, 'deliver_now', lambda *a: False):
                self.assertEqual(materials.remind_activity_deadlines(date(2026, 11, 27)), 0)    # 寄送失敗：不記為已提醒
            with patch.object(materials.notify, 'configured', lambda: True), patch.object(materials.notify, 'deliver_now', lambda *a: sent.append(a) or True):
                self.assertEqual(materials.remind_activity_deadlines(date(2026, 11, 27)), 2)    # 交表前 7 日；同日重試成功
                self.assertEqual(materials.remind_activity_deadlines(date(2026, 11, 27)), 0)    # 同一日只提醒一次
                self.assertEqual(materials.remind_activity_deadlines(date(2026, 11, 28)), 0)    # 6 日前不提醒
                self.assertEqual(materials.remind_activity_deadlines(date(2026, 12, 6)), 2)     # 逾期每日提醒
            self.assertTrue(all('待採購提交' in subject for _, subject, _ in sent))
            self.assertIn('已逾期 2 日', sent[-1][1])


class ActivityDeleteTests(IsolatedAuthTest):
    def test_activities_are_deleted_or_closed_when_tasks_already_use_them(self):
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        store, _ = login('store')
        body = {'start': '2027-01-08', 'end': '2027-01-21', 'deadline': '2026-12-20', 'materials': ['value']}
        used = designer.post('/api/activities', json={**body, 'name': '已提交'}).json()
        spare = designer.post('/api/activities', json={**body, 'name': '未提交'}).json()
        buyer.post(f"/api/workflow?filename=s.csv&activity={used['id']}", content=within(used)).raise_for_status()
        self.assertEqual(store.post('/api/activities/delete', json={'ids': [spare['id']]}).status_code, 403)
        self.assertEqual(buyer.post('/api/activities/delete', json={'ids': []}).status_code, 422)
        result = buyer.post('/api/activities/delete', json={'ids': [used['id'], spare['id']]}).json()
        self.assertEqual(result, {'deleted': 1, 'closed': 1})
        self.assertEqual(designer.get('/api/activities').json(), [])
        self.assertEqual([(a['name'], a['closed']) for a in designer.get('/api/activities?closed=true').json()], [('已提交', True)])
        self.assertEqual(buyer.get('/api/activities/due').json(), [])


class TemplateMaterialTests(IsolatedAuthTest):
    def test_marketing_uploads_a_poster_template_as_material(self):
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        import fitz
        doc = fitz.open(); doc.new_page(width=200, height=280); doc.new_page(width=200, height=280); pdf = doc.tobytes(); doc.close()
        self.assertEqual(designer.post('/api/materials/template?name=x', content=b'%PDF-1.4\n' + b'0' * 100).status_code, 422)   # 只有檔頭
        self.assertEqual(buyer.post('/api/materials/template?name=x', content=pdf).status_code, 403)
        self.assertEqual(designer.post('/api/materials/template?name=x', content=b'not a poster').status_code, 422)
        self.assertEqual(designer.post('/api/materials/template?name=x').status_code, 422)          # 新增須上傳檔案
        made = designer.post('/api/materials/template?name=聖誕 A2 舊海報&page=2&filename=xmas.pdf', content=pdf).json()
        self.assertEqual((made['kind'], made['file_type'], made['page'], made['file_name']), ('template', 'application/pdf', 2, 'xmas.pdf'))
        self.assertNotIn('file', made)
        listed = buyer.get('/api/materials').json()['modules']
        self.assertEqual([(m['name'], m['kind']) for m in listed], [('聖誕 A2 舊海報', 'template')])
        got = buyer.get(f"/api/materials/{made['id']}/file")
        self.assertEqual((got.content, got.headers['content-type']), (pdf, 'application/pdf'))
        renamed = designer.post(f"/api/materials/template?id={made['id']}&name=聖誕 A2&page=1").json()   # 不上傳＝沿用原檔
        self.assertEqual((renamed['name'], renamed['page']), ('聖誕 A2', 1))
        self.assertEqual(buyer.get(f"/api/materials/{made['id']}/file").content, pdf)
        from PIL import Image
        buf = io.BytesIO(); Image.new('RGB', (40, 60), 'white').save(buf, 'PNG'); png = buf.getvalue()
        self.assertEqual(designer.post('/api/materials/template?name=x', content=b'\x89PNG\r\n\x1a\n').status_code, 422)  # 8 位元組檔頭
        designer.post(f"/api/materials/template?id={made['id']}&name=聖誕 A2&filename=blank.png", content=png).raise_for_status()
        self.assertEqual(buyer.get(f"/api/materials/{made['id']}/file").headers['content-type'], 'image/png')
        # 版式更新接口不可覆寫上傳的底圖（否則類型變成版式、原檔下載 404）
        layout = {'name': '覆寫', 'widthMm': 420, 'heightMm': 594, 'dpi': 150, 'rows': [3, 3], 'heights': [1, 1], 'bg': '#ffffff'}
        self.assertEqual(designer.put(f"/api/materials/{made['id']}", json=layout).status_code, 409)
        self.assertEqual(buyer.get(f"/api/materials/{made['id']}/file").status_code, 200)
        # Existing calendar activities can use newly uploaded templates without editing the activity.
        existing = designer.post('/api/activities', json={'name': '舊活動', 'start': '2026-12-20', 'end': '2026-12-31',
                                                          'materials': ['value']}).json()
        result = buyer.post(f"/api/workflow?filename=s.csv&activity={existing['id']}&material=module:{made['id']}", content=within(existing))
        result.raise_for_status()
        self.assertEqual(designer.get('/api/workflow/' + result.json()['campaign_id']).json()['material'], f"module:{made['id']}")
        # 海報活動可選模板物料；採購按此提交
        activity = designer.post('/api/activities', json={'name': '聖誕', 'start': '2026-12-20', 'end': '2026-12-31',
                                                          'materials': ['a2', f"module:{made['id']}"]}).json()
        self.assertEqual([m['name'] for m in activity['materials']], ['A2 海報 · 18 件', '聖誕 A2'])
        cid = buyer.post(f"/api/workflow?filename=s.csv&activity={activity['id']}&material=module:{made['id']}", content=within(activity)).json()['campaign_id']
        self.assertEqual(designer.get(f'/api/workflow/{cid}').json()['material'], f"module:{made['id']}")


class ActivityDateTests(IsolatedAuthTest):
    def test_impossible_dates_are_refused_and_bad_stored_dates_do_not_break_lists(self):
        from backend import materials
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        body = {'name': '二月', 'start': '2027-02-01', 'end': '2027-02-28', 'materials': ['value']}
        self.assertEqual(designer.post('/api/activities', json={**body, 'end': '2027-02-31'}).status_code, 422)
        self.assertEqual(designer.post('/api/activities', json={**body, 'deadline': '2027-02-30'}).status_code, 422)
        made = designer.post('/api/activities', json={**body, 'deadline': '2027-01-10'}).json()
        db = materials.connect()                                    # 舊資料：寫入了不存在的日期
        with db:
            db.execute("UPDATE activities SET start='2027-02-31', deadline='2027-02-30' WHERE id=?", (made['id'],))
        db.close()
        self.assertEqual(buyer.get('/api/activities').status_code, 200)
        self.assertEqual(buyer.get('/api/activities/due').status_code, 200)
        self.assertEqual(materials.activity_dates(made['id']), (None, None))
        materials.remind_activity_deadlines()


class MaterialValidationTests(IsolatedAuthTest):
    def test_module_sizes_follow_the_editor_and_odd_values_are_field_errors(self):
        designer, _ = login('designer')
        body = {'name': '小卡', 'widthMm': 50, 'heightMm': 50, 'dpi': 72, 'rows': [2], 'heights': [1], 'bg': '#ffffff'}
        self.assertEqual(designer.post('/api/materials', json=body).status_code, 422)                  # 142 px：編輯器不能用
        ok = designer.post('/api/materials', json={**body, 'widthMm': 100, 'heightMm': 140, 'dpi': 150})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual(designer.post('/api/materials', json={**body, 'widthMm': 100, 'heightMm': 140, 'dpi': 150, 'rows': [True]}).status_code, 422)
        bad = designer.post('/api/activities', json={'name': 'x', 'start': '2027-01-01', 'end': '2027-01-02', 'materials': [{}]})
        self.assertEqual(bad.status_code, 422)

    def test_template_page_must_exist_in_the_file(self):
        designer, _ = login('designer')
        import fitz
        doc = fitz.open(); doc.new_page(width=200, height=280); pdf = doc.tobytes(); doc.close()
        refused = designer.post('/api/materials/template?name=一頁&page=2&filename=one.pdf', content=pdf)
        self.assertEqual(refused.status_code, 422)
        self.assertIn('只有 1 頁', refused.json()['detail'])
        self.assertEqual(designer.get('/api/materials').json()['modules'], [])
        made = designer.post('/api/materials/template?name=一頁&page=1&filename=one.pdf', content=pdf).json()
        self.assertEqual(designer.post(f"/api/materials/template?id={made['id']}&name=一頁&page=3").status_code, 422)   # 沿用原檔亦檢查
        self.assertEqual(designer.get(f"/api/materials/{made['id']}").json()['page'], 1)
        from PIL import Image
        buf = io.BytesIO(); Image.new('RGB', (40, 60), 'white').save(buf, 'PNG')
        self.assertEqual(designer.post('/api/materials/template?name=圖&page=2&filename=a.png', content=buf.getvalue()).status_code, 422)

    def test_a_template_still_used_by_a_task_cannot_be_deleted(self):
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        import fitz
        doc = fitz.open(); doc.new_page(width=200, height=280); pdf = doc.tobytes(); doc.close()
        made = designer.post('/api/materials/template?name=舊海報&filename=a.pdf', content=pdf).json()
        cid = buyer.post(f"/api/workflow?filename=s.csv&material=module:{made['id']}", content=SHEET).json()['campaign_id']
        refused = designer.delete(f"/api/materials/{made['id']}")
        self.assertEqual(refused.status_code, 409)
        self.assertIn('仍在使用此底圖', refused.json()['detail'])
        self.assertEqual(buyer.get(f"/api/materials/{made['id']}/file").content, pdf)       # 任務仍可下載底圖
        buyer.post(f'/api/workflow/{cid}/action', json={'action': 'cancel', 'comment': '不需要'}).raise_for_status()
        self.assertEqual(designer.delete(f"/api/materials/{made['id']}").status_code, 200)   # 已取消的任務不再阻擋
