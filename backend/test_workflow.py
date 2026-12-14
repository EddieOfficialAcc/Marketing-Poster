import io
import json
import os
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.app import app
from backend import auth, workflow
from backend.test_support import IsolatedAuthTest, authenticated_client

SHEET = ('活動名稱,商品名稱,規格,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
         '雙十一至優價,商品A,100克,20,1,2026-11-20,2026-11-30,全線分店\n'
         '雙十一至優價,商品B,200克,36,2,2026-11-20,2026-11-30,全線分店\n').encode()
PEOPLE = {'buyer': ('陳採購', ['poster_purchaser']), 'designer': ('李設計', ['poster_marketing']),
          'checker': ('黃核對', ['poster_marketing']), 'store': ('分店同事', ['poster_viewer']), 'nobody': ('無權限', ['other_app']),
          'boss': ('採購經理', ['poster_purchaser']), 'log': ('倉務同事', ['poster_warehouse']),
          'other': ('另一買手', ['poster_purchaser'])}


def mark_change(campaign_id, round_no, field='優惠總價'):
    """模擬本輪有人修改了海報（修改記錄一筆）：有修改才需市場部確認及第二輪。"""
    db = workflow.connect()
    with db:
        db.execute('INSERT INTO review_changes(campaign_id,round,at,actor,actor_name,node_id,product,field,before,after) VALUES(?,?,?,?,?,?,?,?,?,?)',
                   (campaign_id, round_no, workflow.now(), 'buyer', '陳採購', 'node', '米', field, '33', '30'))
    db.close()


def login(username):
    client = TestClient(app)
    with patch.object(auth, 'intranet_login', side_effect=lambda u, p: (u, *PEOPLE[u]) if u in PEOPLE else None):
        response = client.post('/api/auth/login', json={'username': username, 'password': 'pw'})
    return client, response


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class WorkflowTests(IsolatedAuthTest):
    def setUp(self):
        super().setUp()
        self.version = None
        patcher = patch.object(workflow, 'latest_versions', side_effect=lambda ids=None: (
            {cid: self.version for cid in (ids or [])} if self.version and ids is not None else ({} if not self.version else {self.campaign: self.version})))
        patcher.start()
        self.addCleanup(patcher.stop)

    def poster(self, has=True, digest='d1'):
        self.version = {'versionId': 'v1', 'sequence': 3, 'revision': 5, 'savedAt': '2026-11-13T10:00:00+00:00', 'confirmedBy': None, 'digest': digest, 'contentDigest': digest,
                        'hasPoster': has, 'name': '雙十一至優價', 'start': '2026-11-20', 'end': '2026-11-30', 'stores': '全線分店',
                        'savedBy': 'designer', 'products': 2}

    def test_intranet_login_maps_permission_codes_to_roles(self):
        calls = []
        def urlopen(request, timeout):
            calls.append((request.full_url, request.get_header('Authorization'), request.data))
            if request.full_url.endswith('/api/auth/local'):
                return FakeResponse(json.dumps({'jwt': 'J', 'user': {'username': 'Jaydon Shen'}}).encode())
            return FakeResponse(json.dumps({'username': 'Jaydon Shen', 'content_permissions': [{'code': 'MKT_POSTER'}, {'code': 'hotline'}]}).encode())
        env = {'INTRANET_AUTH_URL': 'http://intranet:8082/', 'POSTER_ROLE_CODES_MARKETING': 'mkt_poster'}
        with patch.dict(os.environ, env), patch.object(auth.urllib.request, 'urlopen', side_effect=urlopen):
            response = TestClient(app).post('/api/auth/login', json={'username': 'Jaydon Shen', 'password': 'secret'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual((response.json()['roles'], response.json()['name']), (['marketing'], 'Jaydon Shen'))
        self.assertEqual(json.loads(calls[0][2]), {'identifier': 'Jaydon Shen', 'password': 'secret'})
        self.assertIn('populate[content_permissions][fields]=code', calls[1][0])
        self.assertEqual(calls[1][1], 'Bearer J')
        with auth.database() as db:   # neither the password nor the intranet token is stored
            dump = json.dumps([list(r) for r in db.execute('SELECT * FROM sessions')] + [list(r) for r in db.execute('SELECT * FROM known_users')])
        self.assertNotIn('secret', dump)
        self.assertNotIn('"J"', dump)

    def test_intranet_login_by_email_keeps_the_canonical_username(self):
        def urlopen(request, timeout):
            if request.full_url.endswith('/api/auth/local'):
                return FakeResponse(json.dumps({'jwt': 'J', 'user': {'username': 'designer'}}).encode())
            return FakeResponse(json.dumps({'username': 'designer', 'content_permissions': [{'code': 'poster_marketing'}]}).encode())
        with patch.dict(os.environ, {'INTRANET_AUTH_URL': 'http://intranet:8082/'}), patch.object(auth.urllib.request, 'urlopen', side_effect=urlopen):
            client = TestClient(app)
            self.assertEqual(client.post('/api/auth/login', json={'username': 'Designer@Corp.com', 'password': 'pw'}).status_code, 200)
        self.assertEqual(client.get('/api/auth/me').json()['username'], 'designer')

    def test_intranet_refusals(self):
        _, response = login('nobody')
        self.assertEqual(response.status_code, 403)
        self.assertIn('未獲授權', response.json()['detail'])
        with auth.database() as db:
            stored = db.execute('SELECT codes, roles FROM known_users WHERE username=?', ('nobody',)).fetchone()
        self.assertEqual((json.loads(stored['codes']), json.loads(stored['roles'])), (['other_app'], []))
        _, response = login('stranger')
        self.assertEqual(response.status_code, 401)
        def down(request, timeout):
            raise auth.urllib.error.URLError('down')
        with patch.dict(os.environ, {'INTRANET_AUTH_URL': 'http://intranet:8082'}), patch.object(auth.urllib.request, 'urlopen', side_effect=down):
            response = TestClient(app).post('/api/auth/login', json={'username': 'someone', 'password': 'x'})
        self.assertEqual(response.status_code, 503)

    def test_roles_limit_editing_apis(self):
        buyer, _ = login('buyer')
        store, _ = login('store')
        for client in (buyer, store):
            self.assertEqual(client.post('/api/archives', json={}).status_code, 403)
            self.assertEqual(client.post('/api/cutout-jobs', content=b'x').status_code, 403)
            self.assertEqual(client.get('/api/workflow').status_code, 200)
        self.assertEqual(buyer.delete('/api/campaigns/x').status_code, 403)
        self.assertEqual(store.post('/api/workflow?filename=a.csv', content=SHEET).status_code, 403)
        admin = authenticated_client(app)
        self.assertEqual(admin.get('/api/auth/me').json()['roles'], ['admin'])

    def act(self, client, cid, action, **extra):
        response = client.post(f'/api/workflow/{cid}/action', json={'action': action, **extra})
        return response

    def test_full_flow_purchaser_review_rounds_and_final_approval(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        boss, _ = login('boss')
        log, _ = login('log')
        created = buyer.post('/api/workflow?filename=sheet.csv&priority=high&due=2026-11-18&note=請加新貨標籤&final_approver=boss', content=SHEET)
        self.assertEqual(created.status_code, 200, created.text)
        self.campaign = cid = created.json()['campaign_id']
        self.assertRegex(created.json()['code'], r'^P\d{4}-001$')
        item = buyer.get(f'/api/workflow/{cid}').json()
        self.assertEqual((item['status'], item['name'], item['product_count'], item['priority'], item['final_approver_name']),
                         ('submitted', '雙十一至優價', 2, 'high', '採購經理'))
        self.assertEqual(self.act(buyer, cid, 'claim').status_code, 403)
        self.assertEqual(designer.get(f'/api/workflow/{cid}/sheet').content, SHEET)

        item = self.act(designer, cid, 'claim').json()
        self.assertEqual((item['status'], item['assignee_name']), ('in_design', '李設計'))
        self.poster()
        item = self.act(designer, cid, 'confirm_round').json()      # 完成海報，交採購確認
        self.assertEqual((item['status'], item['progress']['current']), ('in_design', 'leads'))
        processing = buyer.get('/api/workflow?tab=processing').json()
        self.assertEqual(([i['status'] for i in processing['items']], processing['counts']['processing']), (['in_design'], 1))
        self.assertEqual(self.act(designer, cid, 'confirm_round').status_code, 409)   # 市場部不可代採購組長確認
        self.assertIn('review', buyer.get(f'/api/workflow/{cid}').json()['actions'])   # 買手開啟核對
        admin = authenticated_client(app)
        mark_change(cid, 1)                                         # 第一輪有修改：組長、主管、市場部依次確認
        for _ in range(3):
            item = self.act(admin, cid, 'confirm_round').json()
        self.assertEqual((item['status'], item['progress']['round'], item['progress']['current']), ('revising', 2, 'leads'))
        for _ in range(2):                                          # 第二輪沒有修改：組長、主管確認後交最終確認
            item = self.act(admin, cid, 'confirm_round').json()
        self.assertEqual((item['status'], item['locked']), ('final_review', True))  # handed to the final approver, locked
        self.assertEqual(self.act(buyer, cid, 'final_approve').status_code, 403)
        item = self.act(boss, cid, 'final_approve').json()
        self.assertEqual((item['status'], item['confirmed_by_name'], item['step']), ('approved', '採購經理', 6))   # 新流程共 6 步
        self.assertIn('export', log.get(f'/api/workflow/{cid}').json()['actions'])
        self.assertNotIn('export', buyer.get(f'/api/workflow/{cid}').json()['actions'])
        actions = [(e['actionName'], e['toName']) for e in reversed(item['events'])]
        self.assertEqual((actions[:2], actions[-2:]), ([('提交活動表', '待製作'), ('接手製作', '第一輪')],
                                                       [('確認', '待市場部主管確認'), ('最終確認', '可印刷')]))
        self.assertNotIn('提交採購審核', [a for a, _ in actions])    # 舊流程已停用
        listed = buyer.get('/api/workflow?tab=done').json()
        self.assertEqual(([i['code'] for i in listed['items']], listed['counts']), ([item['code']], {'round1': 0, 'round2': 0, 'done': 1, 'processing': 0}))
        self.assertIn('雙十一至優價', buyer.get('/api/workflow/export').content.decode('utf-8-sig'))

    def test_csv_export_lists_each_unfinished_task_once(self):
        # 「processing」分頁包含第一輪及第二輪，匯出時不可與兩個分頁重複合併。
        buyer, _ = login('buyer')
        code = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['code']
        lines = buyer.get('/api/workflow/export').content.decode('utf-8-sig').splitlines()
        self.assertEqual(sum(line.startswith(code + ',') for line in lines), 1)
        self.assertEqual(len(lines), 2)

    def test_two_purchase_rounds_then_the_marketing_supervisor_confirms(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        boss, _ = login('boss')
        checker, _ = login('checker')
        self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.act(designer, cid, 'claim')
        self.poster()
        admin = authenticated_client(app)
        self.act(designer, cid, 'confirm_round')                    # 第一輪：市場部完成海報
        for _ in range(4):                                          # 兩輪都沒有修改：每輪組長、主管確認（不用市場部再確認）
            item = self.act(admin, cid, 'confirm_round').json()
        self.assertEqual((item['status'], item['review_round'], item['locked']), ('final_review', 2, True))
        self.assertEqual(self.act(designer, cid, 'final_approve').status_code, 403)   # 只限市場部主管
        self.assertEqual(self.act(boss, cid, 'final_approve').status_code, 403)
        item = self.act(checker, cid, 'final_reject', comment='顏色要改').json()
        self.assertEqual((item['status'], item['progress']['current']), ('revising', 'design'))
        self.poster(digest='d9')
        self.act(designer, cid, 'confirm_round')                    # 按意見修改後，第二輪重新確認
        for _ in range(2):
            item = self.act(admin, cid, 'confirm_round').json()
        self.assertEqual((item['status'], item['review_round']), ('final_review', 2))
        item = self.act(checker, cid, 'final_approve').json()
        self.assertEqual((item['status'], item['confirmed_by_name']), ('approved', '黃核對'))
        self.assertEqual(self.act(designer, cid, 'reopen').status_code, 422)          # reason required
        self.assertEqual(self.act(designer, cid, 'reopen', comment='門店要改').json()['status'], 'in_design')

    def test_old_purchase_review_continues_with_round_confirms(self):
        # 舊流程「待採購審核」的任務沒有按鈕可推進：改按每輪確認（按已提交的輪次）。
        designer, _ = login('designer')
        admin = authenticated_client(app)
        self.campaign = cid = admin.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.poster()
        db = workflow.connect()
        with db:                                                    # 升級前已在「待採購審核」的舊任務
            db.execute("UPDATE workflow SET status='pur_review', review_round=1 WHERE campaign_id=?", (cid,))
        db.close()
        item = admin.get(f'/api/workflow/{cid}').json()
        self.assertEqual((item['status'], item['progress']['round'], item['progress']['current']), ('pur_review', 1, 'leads'))
        self.assertIn('confirm_buyer', item['actions'])
        mark_change(cid, 1)                                                     # 第一輪有修改：須市場部確認及第二輪
        for _ in range(3):
            item = self.act(admin, cid, 'confirm_round').json()
        self.assertEqual((item['status'], item['progress']['round']), ('revising', 2))
        stale = self.act(admin, cid, 'confirm_round', round='2', stage='supervisor')   # 連按兩下：上一步已過
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(admin.get(f'/api/workflow/{cid}').json()['progress']['current'], 'leads')    # 第二輪直接交買手／組長
        for _ in range(2):                                                      # 第二輪沒有修改：組長、主管確認後即交最終確認
            item = self.act(admin, cid, 'confirm_round').json()
        self.assertEqual(item['status'], 'final_review')
        self.assertEqual([st['people'][0]['name'] for st in item['progress']['stages'] if st['key'] == 'marketing'], ['系統（本輪沒有修改）'])

    def test_a_round_without_changes_skips_marketing_but_still_goes_to_the_second_round(self):
        admin = authenticated_client(app)
        self.campaign = cid = admin.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.poster()
        self.act(admin, cid, 'claim')
        for stage in ('design', 'leads'):
            item = self.act(admin, cid, 'confirm_round', round='1', stage=stage).json()
        item = self.act(admin, cid, 'confirm_round', round='1', stage='supervisor').json()   # 第一輪沒有任何修改
        self.assertNotIn('detail', item, item.get('detail'))
        # 本輪沒有修改：不用市場部再確認，但仍須走第二輪（第一輪 → 第二輪 → 市場部主管最終確認）
        self.assertEqual((item['status'], item['review_round'], item['progress']['current']), ('revising', 2, 'leads'))
        self.assertIn('不需市場部再確認', item['events'][0]['comment'])
        for stage in ('leads', 'supervisor'):                                     # 第二輪組長、主管確認後才交最終確認
            item = self.act(admin, cid, 'confirm_round', round='2', stage=stage).json()
        self.assertEqual(item['status'], 'final_review')

    def test_admin_sets_the_workflow_roles_without_editing_env(self):
        admin = authenticated_client(app)
        buyer, _ = login('buyer')
        login('boss')
        self.assertEqual(buyer.get('/api/workflow/roles').status_code, 403)
        roles = admin.get('/api/workflow/roles').json()
        default = roles['supervisors']['default']
        self.assertEqual((roles['supervisors']['people'], roles['supervisors']['custom']), (default, False))
        self.assertEqual(admin.put('/api/workflow/roles', json={}).status_code, 422)
        saved = admin.put('/api/workflow/roles', json={'supervisors': ['boss', '採購經理'], 'leads': ['other']}).json()
        self.assertEqual((saved['supervisors']['people'], saved['supervisors']['custom']), (['boss', '採購經理'], True))
        self.assertTrue(workflow.is_pur_supervisor({'username': 'boss', 'name': '採購經理', 'permissions': ['submit']}))   # 立即生效
        self.assertEqual(admin.put('/api/workflow/roles', json={'supervisors': []}).json()['supervisors']['people'], default)   # 清空＝沿用預設
        self.assertEqual(admin.put('/api/workflow/roles', json={'leads': 'x'}).status_code, 422)

    def test_each_request_gets_the_next_poster_number_from_pop_5100(self):
        buyer, _ = login('buyer')
        first = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        second = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.assertEqual(buyer.get(f'/api/workflow/{first}').json()['pop_code'], 'POP-5100')
        self.assertEqual(buyer.get(f'/api/workflow/{second}').json()['pop_code'], 'POP-5101')
        self.assertIn('POP-5101', buyer.get('/api/workflow/export').content.decode('utf-8-sig'))

    def test_marketing_types_the_pop_code_by_hand_and_buyers_cannot(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        first = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        second = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.assertEqual(buyer.put(f'/api/workflow/{first}/pop', json={'popCode': 'POP-4515'}).status_code, 403)
        self.assertEqual(designer.put(f'/api/workflow/{first}/pop', json={'popCode': 'pop 4515'}).json()['pop_code'], 'POP-4515')
        item = buyer.get(f'/api/workflow/{first}').json()
        self.assertEqual(item['pop_code'], 'POP-4515')
        self.assertIn('POP-5100 → POP-4515', item['events'][0]['comment'])
        designer.put(f'/api/workflow/{first}/pop', json={'popCode': 'pop-4515_a3'}).raise_for_status()
        self.assertEqual(buyer.get(f'/api/workflow/{first}').json()['pop_code'], 'POP-4515_A3')
        self.assertEqual(designer.put(f'/api/workflow/{first}/pop', json={'popCode': '4515_../'}).status_code, 422)
        self.assertEqual(designer.put(f'/api/workflow/{second}/pop', json={'popCode': '4515'}).status_code, 409)   # 不可重複
        self.assertEqual(designer.put(f'/api/workflow/{second}/pop', json={'popCode': 'ABC'}).status_code, 422)

    def test_pop_change_rejects_confirmation_of_old_retail_preview(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.act(designer, cid, 'claim').raise_for_status()
        self.poster()
        designer.put(f'/api/workflow/{cid}/pop', json={'popCode': '4515_A3'}).raise_for_status()
        with patch.object(workflow, 'latest_project', return_value={'template': 'retail', 'posterCode': 'POP-5100'}):
            response = self.act(designer, cid, 'confirm_round')
        self.assertEqual(response.status_code, 409)
        self.assertIn('POP Code', response.json()['detail'])

    def test_existing_requests_keep_no_poster_number_after_upgrade(self):
        db = workflow.connect()
        with db:
            db.execute('DROP INDEX workflow_pop_no')
            db.execute('ALTER TABLE workflow DROP COLUMN pop_no')
            db.execute("INSERT INTO workflow(campaign_id,code,name,status,created_by,created_by_name,created_at,updated_at) "
                       "VALUES('old','P2611-001','x','submitted','buyer','陳採購','2026-11-01','2026-11-01')")
        db.close()
        buyer, _ = login('buyer')
        new = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.assertIsNone(buyer.get('/api/workflow/old').json()['pop_code'])          # 舊申請不佔用編號
        self.assertEqual(buyer.get(f'/api/workflow/{new}').json()['pop_code'], 'POP-5100')

    def test_review_deadline_locks_the_poster_and_saves_are_refused(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        login('boss')
        self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv&final_approver=boss&lock_at=2020-01-01T00:00:00Z',
                                         content=SHEET).json()['campaign_id']
        self.assertEqual(buyer.get(f'/api/workflow/{cid}').json()['status'], 'submitted')   # nothing to lock yet
        self.act(designer, cid, 'claim')
        self.poster()
        item = buyer.get(f'/api/workflow/{cid}').json()
        self.assertEqual((item['status'], item['events'][0]['actionName'], item['events'][0]['actor_name']), ('final_review', '到期鎖定', '系統'))
        with self.assertRaises(workflow.HTTPException) as refused:
            workflow.ensure_editable(cid)
        self.assertEqual(refused.exception.status_code, 423)
        self.assertEqual(self.act(designer, cid, 'confirm_round').status_code, 409)

    def test_final_approver_must_be_a_known_purchaser(self):
        buyer, _ = login('buyer')
        login('designer')
        login('store')
        self.assertEqual(buyer.post('/api/workflow?filename=sheet.csv&final_approver=store', content=SHEET).status_code, 422)
        self.assertEqual(buyer.post('/api/workflow?filename=sheet.csv&final_approver=ghost', content=SHEET).status_code, 422)

    def test_notices_go_to_whoever_acts_next(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        with auth.database() as db:
            db.execute("UPDATE known_users SET email=username||'@corp.test'")
        sent = []
        with patch.dict(os.environ, {'SMTP_HOST': 'mail.test'}), patch.object(workflow.notify, 'send', side_effect=lambda to, subject, body: sent.append((to, subject)) or True):
            self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
            self.act(designer, cid, 'claim')
            self.poster()
            self.act(designer, cid, 'confirm_round')
        self.assertEqual(sent[0][0], ['designer@corp.test'])          # new request → 市場部
        self.assertIn('第 1 輪待採購組長確認', sent[-1][1])              # 市場部完成海報 → 採購組長

    def test_each_confirm_step_emails_who_confirms_next(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        boss, _ = login('boss')
        login('other')   # 採購主管按顯示名稱設定，亦須找到電郵
        with auth.database() as db:
            db.execute("UPDATE known_users SET email=username||'@corp.test'")
        sent = []
        env = {'SMTP_HOST': 'mail.test', 'POSTER_PURCHASE_LEADS': 'boss', 'POSTER_PURCHASE_SUPERVISORS': '另一買手'}
        with patch.dict(os.environ, env), patch.object(workflow.notify, 'send', side_effect=lambda to, subject, body: sent.append((to, subject)) or True):
            self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
            self.act(designer, cid, 'claim')
            self.assertFalse([s for s in sent if '確認' in s[1]])          # 未有海報預覽：未通知確認
            self.poster()
            workflow.announce_stage(cid)                                    # 生成預覽後保存：市場部未完成海報，未通知組長
            self.assertFalse([s for s in sent if '輪待' in s[1]])
            self.act(designer, cid, 'confirm_round')                       # 市場部完成海報 → 通知組長
            workflow.announce_stage(cid)                                    # 同一步只寄一次
            self.act(boss, cid, 'confirm_round')
            self.act(designer, cid, 'confirm_round', round='1', stage='supervisor')   # 不是採購主管
        stages = [(s[1].split('：')[0], s[0]) for s in sent if '輪待' in s[1]]
        self.assertEqual(stages[0][0], '[海報] 第 1 輪待採購組長確認')
        self.assertIn('boss@corp.test', stages[0][1])
        self.assertEqual(stages[1], ('[海報] 第 1 輪待採購主管確認', ['other@corp.test']))
        self.assertEqual(len(stages), 2)

    def test_optional_next_mail_uses_current_actor_and_does_not_repeat_skipped_stage(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        lead, _ = login('boss')
        with auth.database() as db:
            db.execute("UPDATE known_users SET email=username||'@corp.test'")
        self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.act(designer, cid, 'claim').raise_for_status()
        self.poster()
        env = {'SMTP_HOST': 'mail.test', 'POSTER_PURCHASE_LEADS': 'boss', 'POSTER_PURCHASE_SUPERVISORS': 'missing'}
        with patch.dict(os.environ, env), patch.object(workflow.notify, 'send', return_value=True) as send:
            self.assertEqual(self.act(designer, cid, 'confirm_round', notifyNext='no').status_code, 422)
            self.assertEqual(self.act(designer, cid, 'confirm_round', notifyNext=False).json()['nextMail'], 'skipped')
            workflow.announce_stage(cid)
            send.assert_not_called()
            self.assertEqual(self.act(buyer, cid, 'confirm_buyer', notifyNext=True).json()['nextMail'], 'queued')
            self.assertEqual(send.call_args.args[0], ['boss@corp.test'])
            self.assertEqual(self.act(lead, cid, 'confirm_round', notifyNext=True).json()['nextMail'], 'no_address')
            self.assertEqual(send.call_count, 1)

    def test_notice_queue_failure_does_not_block_or_falsely_mark_delivery(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.act(designer, cid, 'claim').raise_for_status()
        self.poster()
        with patch.object(workflow.notify, 'configured', return_value=True), patch.object(workflow.notify, 'addresses', return_value=['x@example.test']), patch.object(workflow.notify, 'send', side_effect=[False, True]):
            self.assertEqual(self.act(designer, cid, 'confirm_round', notifyNext=True).json()['nextMail'], 'failed')
            self.assertEqual(workflow.announce_stage(cid), 'queued')
            self.assertEqual(workflow.announce_stage(cid), 'already')

    def test_reminder_before_the_review_deadline_is_sent_once(self):
        from datetime import datetime, timedelta, timezone
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        with auth.database() as db:
            db.execute("UPDATE known_users SET email=username||'@corp.test'")
        soon = (datetime.now(timezone.utc) + timedelta(hours=5)).isoformat()
        self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.act(designer, cid, 'claim')
        self.poster()
        self.act(designer, cid, 'confirm_round')
        self.act(buyer, cid, 'set_final', lockAt=soon)
        sent = []
        with patch.dict(os.environ, {'SMTP_HOST': 'mail.test'}), patch.object(workflow.notify, 'deliver_now', return_value=False):
            self.assertEqual(workflow.remind_before_lock(), 0)        # 寄送失敗：不記為已提醒
        with patch.dict(os.environ, {'SMTP_HOST': 'mail.test'}), patch.object(workflow.notify, 'deliver_now', side_effect=lambda to, subject, body: sent.append((to, subject, body)) or True):
            self.assertEqual(workflow.remind_before_lock(), 1)        # 下一次檢查重寄
            self.assertEqual(workflow.remind_before_lock(), 0)        # 同一截止時間只提醒一次
        self.assertEqual(sent[0][0], ['buyer@corp.test'])
        self.assertIn('即將鎖定', sent[0][1])

    def test_return_to_purchaser_and_resubmit_corrected_sheet(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        item = designer.post(f'/api/workflow/{cid}/action', json={'action': 'return', 'comment': '缺少規格'}).json()
        self.assertEqual(item['status'], 'returned')
        self.assertIn('resubmit', buyer.get(f'/api/workflow/{cid}').json()['actions'])
        fixed = SHEET.replace(b'2026-11-30', b'2026-12-05')
        item = buyer.put(f'/api/workflow/{cid}/sheet?filename=fixed.csv&note=已補規格', content=fixed).json()
        self.assertEqual((item['status'], item['end'], item['sheet']['filename']), ('submitted', '2026-12-05', 'fixed.csv'))
        other, _ = login('checker')
        self.assertEqual(other.put(f'/api/workflow/{cid}/sheet?filename=x.csv', content=fixed).status_code, 403)
        bad = buyer.post('/api/workflow?filename=bad.csv', content=b'activity,name\n1,2\n')
        self.assertEqual(bad.status_code, 422)

    def test_strapi_nested_permission_codes_map_to_a_role(self):
        def urlopen(request, timeout):
            if request.full_url.endswith('/api/auth/local'):
                return FakeResponse(json.dumps({'jwt': 'tok', 'user': {'username': 'buyer-1'}}).encode())
            return FakeResponse(json.dumps({'displayName': '採購甲', 'content_permissions': {'data': [
                {'id': 3, 'attributes': {'code': 'poster_purchaser'}}]}}).encode())
        with patch.dict(os.environ, {'INTRANET_AUTH_URL': 'http://intranet:8082'}), patch.object(auth.urllib.request, 'urlopen', side_effect=urlopen):
            response = TestClient(app).post('/api/auth/login', json={'username': 'buyer-1', 'password': 'pw'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual((response.json()['roles'], response.json()['policies']['confirmByOther']), (['purchaser'], False))

    def test_admin_maps_an_unknown_intranet_code_onto_a_role(self):
        _, refused = login('nobody')
        self.assertEqual(refused.status_code, 403)
        admin = authenticated_client(app)
        self.assertEqual(login('buyer')[0].get('/api/auth/role-grants').status_code, 403)
        listed = admin.get('/api/auth/role-grants').json()
        person = next(u for u in listed['users'] if u['username'] == 'nobody')
        self.assertEqual((person['codes'], person['roles']), (['other_app'], []))
        self.assertEqual(admin.post('/api/auth/role-grants', json={'role': 'viewer', 'code': 'other_app'}).status_code, 200)
        client, response = login('nobody')
        self.assertEqual((response.status_code, response.json()['roles']), (200, ['viewer']))
        self.assertEqual(client.get('/api/workflow').status_code, 200)
        self.assertEqual(admin.delete('/api/auth/role-grants', params={'role': 'viewer', 'code': 'other_app'}).status_code, 200)

    def test_grant_updates_the_open_session(self):
        store, response = login('store')
        self.assertEqual(response.json()['roles'], ['viewer'])
        admin = authenticated_client(app)
        admin.post('/api/auth/role-grants', json={'role': 'marketing', 'code': 'poster_viewer'})
        self.assertEqual(store.get('/api/auth/me').json()['roles'], ['marketing', 'viewer'])
        self.assertEqual(store.get('/api/auth/users').status_code, 200)

    def test_editor_saves_move_the_workflow(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        self.campaign = cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        person = {'username': 'designer', 'name': '李設計', 'permissions': ['view', 'edit', 'confirm']}
        workflow.after_version_saved(cid, {'sequence': 1, 'revision': 1, 'confirmed_by': None}, person, False)
        self.poster()
        self.assertEqual(buyer.get(f'/api/workflow/{cid}').json()['status'], 'in_design')
        # Saving with confirmed=True no longer approves anything: approval is the 採購 review.
        workflow.after_version_saved(cid, {'sequence': 2, 'revision': 2, 'confirmed_by': 'designer'}, person, True)
        self.assertEqual(buyer.get(f'/api/workflow/{cid}').json()['status'], 'in_design')
        self.act(designer, cid, 'confirm_round')
        self.act(authenticated_client(app), cid, 'confirm_round')         # 採購組長已確認
        workflow.after_version_saved(cid, {'sequence': 3, 'revision': 3, 'confirmed_by': None}, person, False)
        item = buyer.get(f'/api/workflow/{cid}').json()
        self.assertEqual((item['status'], item['events'][0]['actionName']), ('in_design', '確認後再修改'))
        self.assertEqual(item['progress']['current'], 'leads')                 # 組長須重新確認


class PrintPdfTests(IsolatedAuthTest):
    def test_lossless_print_pdf_keeps_every_pixel(self):
        import zlib, re
        from PIL import Image
        image = Image.new('RGB', (300, 400), (12, 34, 56))
        image.putpixel((5, 5), (255, 0, 0))
        png = io.BytesIO()
        image.save(png, 'PNG', dpi=(150, 150))
        normal = workflow.poster_pdf(png.getvalue())
        lossless = workflow.poster_pdf(png.getvalue(), lossless=True)
        self.assertIn(b'/DCTDecode', normal)
        self.assertIn(b'/FlateDecode', lossless)
        length = int(re.search(rb'/FlateDecode /Length (\d+)', lossless).group(1))
        start = lossless.index(b'stream\n', lossless.index(b'/FlateDecode')) + 7
        pixels = zlib.decompress(lossless[start:start + length])
        self.assertEqual(pixels, image.tobytes())

    def test_tiny_original_size_pdf_is_not_flipped(self):
        import re
        from PIL import Image
        png = io.BytesIO()
        Image.new('RGB', (200, 200), 'red').save(png, 'PNG', dpi=(600, 600))   # 8.47 mm 方形：固定上下 14 mm 白框會令縮放為負
        pdf = workflow.poster_pdf(png.getvalue())
        page = float(re.search(rb'/MediaBox \[0 0 ([\d.]+)', pdf).group(1))
        w, b, c, h, x, y = map(float, re.search(rb'q ([-\d. ]+) cm', pdf).group(1).split())
        self.assertAlmostEqual(page, 200*72/600, places=3)
        self.assertTrue(w > 0 and h > 0 and b == c == 0 and x >= 0 and y >= 0 and x + w <= page + 1e-3)
        self.assertGreaterEqual(h, page*0.9 - 1e-3)                              # 白框每邊最多 5%
        with self.assertRaises(workflow.HTTPException):
            workflow.poster_pdf(png.getvalue(), margin_mm=(4, 200), paper='a4')  # 指定紙張時白框過大即拒絕


class PurgeTests(IsolatedAuthTest):
    def test_admin_purges_tasks_with_their_records(self):
        admin = authenticated_client(app)
        buyer, _ = login('buyer')
        ids = [buyer.post('/api/workflow?filename=s.csv', content=SHEET).json()['campaign_id'] for _ in range(2)]
        self.assertEqual(buyer.post('/api/workflow/purge', json={'ids': ids}).status_code, 403)
        self.assertEqual(admin.post('/api/workflow/purge', json={'ids': []}).status_code, 422)
        self.assertEqual(admin.post('/api/workflow/purge', json={'ids': [ids[0]]}).json(), {'deleted': 1, 'versions': 0, 'batches': 0})
        self.assertEqual([i['campaign_id'] for i in admin.get('/api/workflow?tab=processing').json()['items']], [ids[1]])
        self.assertEqual(admin.get(f'/api/workflow/{ids[0]}').status_code, 404)
        db = workflow.connect()
        try:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM workflow_events WHERE campaign_id=?', (ids[0],)).fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM workflow_sheets WHERE campaign_id=?', (ids[0],)).fetchone()[0], 0)
        finally:
            db.close()


class SheetPairingTests(IsolatedAuthTest):
    def test_same_named_products_pair_the_same_way_whatever_the_canvas_order(self):
        # 第一行只填名稱「餅乾」$10，第二行以 Item_ID 123 指定另一件「餅乾」$20：調換兩張卡的位置，配對及核對結果不變。
        by_id = {'type': 'product', 'id': 'by-id', 'name': '餅乾', 'price': '20', 'quantity': 1, 'productId': 'p123',
                 'pictures': [{'productId': 'p123', 'code': ''}]}
        by_name = {'type': 'product', 'id': 'by-name', 'name': '餅乾', 'price': '10', 'quantity': 1, 'productId': 'p9',
                   'pictures': [{'productId': 'p9', 'code': ''}]}
        rows = [{'name': '餅乾', 'price': '10'}, {'productid': '123', 'price': '20'}]
        for nodes in ([by_id, by_name], [by_name, by_id]):
            project = {'nodes': nodes, 'products': [{'id': 'p123', 'externalId': '123'}, {'id': 'p9'}]}
            matched, _ = workflow.match_sheet_rows(project, rows)
            self.assertEqual({i: n['id'] for i, n in matched.items()}, {0: 'by-name', 1: 'by-id'})

    def test_same_named_products_without_codes_pair_by_spec_and_price(self):
        small = {'type': 'product', 'id': 'small', 'name': '餅乾', 'spec': '100g', 'price': '10', 'quantity': 1}
        large = {'type': 'product', 'id': 'large', 'name': '餅乾', 'spec': '200g', 'price': '20', 'quantity': 1}
        rows = [{'name': '餅乾', 'spec': '100g', 'price': '10'}, {'name': '餅乾', 'spec': '200g', 'price': '20'}]
        for nodes in ([small, large], [large, small]):
            matched, _ = workflow.match_sheet_rows({'nodes': nodes, 'products': []}, rows)
            self.assertEqual({i: n['id'] for i, n in matched.items()}, {0: 'small', 1: 'large'})

    def test_same_named_same_spec_and_price_products_pair_by_brand(self):
        a = {'type': 'product', 'id': 'a', 'name': '餅乾', 'brand': '甲牌', 'spec': '100g', 'price': '10', 'quantity': 1}
        b = {'type': 'product', 'id': 'b', 'name': '餅乾', 'brand': '乙牌', 'spec': '100g', 'price': '10', 'quantity': 1}
        rows = [{'name': '餅乾', 'brand': '甲牌', 'spec': '100g', 'price': '10'}, {'name': '餅乾', 'brand': '乙牌', 'spec': '100g', 'price': '10'}]
        for nodes in ([a, b], [b, a]):
            matched, _ = workflow.match_sheet_rows({'nodes': nodes, 'products': []}, rows)
            self.assertEqual({i: n['id'] for i, n in matched.items()}, {0: 'a', 1: 'b'})

    def test_a3_fingerprint_notices_products_swapping_pictures(self):
        assets = [{'id': 'rice', 'imageUrl': {'assetHash': 'r' * 64}}, {'id': 'bean', 'imageUrl': {'assetHash': 'b' * 64}}]
        card = lambda node_id, asset: {'type': 'product', 'id': node_id, 'productId': asset, 'pictures': [{'productId': asset}]}
        before = {'products': assets, 'nodes': [card('米', 'rice'), card('豆', 'bean')]}
        swapped = {'products': assets, 'nodes': [card('米', 'bean'), card('豆', 'rice')]}
        laid_out = {'products': assets, 'nodes': [card('豆', 'bean'), card('米', 'rice')]}   # A3 排版只改了卡的次序
        key = lambda project: workflow.derive_fingerprint('value', b'sheet', project)
        self.assertNotEqual(key(before), key(swapped))
        self.assertEqual(key(before), key(laid_out))

    def test_same_named_products_differing_only_in_strike_pair_whatever_the_order(self):
        struck = {'type': 'product', 'id': 'struck', 'name': '餅乾', 'price': '10', 'originalPrice': '15', 'originalStrike': True, 'quantity': 1}
        plain = {'type': 'product', 'id': 'plain', 'name': '餅乾', 'price': '10', 'originalPrice': '15', 'quantity': 1}
        rows = [{'name': '餅乾', 'price': '10', 'originalPrice': '15', 'originalStrike': True}, {'name': '餅乾', 'price': '10', 'originalPrice': '15'}]
        for nodes in ([struck, plain], [plain, struck]):
            matched, _ = workflow.match_sheet_rows({'nodes': nodes, 'products': []}, rows)
            self.assertEqual({i: n['id'] for i, n in matched.items()}, {0: 'struck', 1: 'plain'})

    def test_a3_fingerprint_notices_two_items_in_one_slot_swapping_pictures(self):
        assets = [{'id': 'r', 'sku': 'R1', 'imageUrl': {'assetHash': 'r' * 64}}, {'id': 'b', 'sku': 'B2', 'imageUrl': {'assetHash': 'b' * 64}}]
        swapped = [{'id': 'r', 'sku': 'R1', 'imageUrl': {'assetHash': 'b' * 64}}, {'id': 'b', 'sku': 'B2', 'imageUrl': {'assetHash': 'r' * 64}}]
        slot = {'type': 'product', 'id': 'slot', 'productId': 'r', 'pictures': [{'productId': 'r'}, {'productId': 'b'}]}
        key = lambda products: workflow.derive_fingerprint('value', b'sheet', {'products': products, 'nodes': [slot]})
        self.assertNotEqual(key(assets), key(swapped))

    def test_replacing_a_picture_under_the_same_name_is_logged(self):
        node = {'type': 'product', 'id': 'n', 'name': '米', 'productId': 'rice', 'pictures': [{'productId': 'rice'}]}
        old = {'nodes': [node], 'products': [{'id': 'rice', 'filename': 'rice.png', 'sku': 'R1', 'imageUrl': {'assetHash': 'a' * 64}}]}
        new = {'nodes': [node], 'products': [{'id': 'rice', 'filename': 'rice.png', 'sku': 'R1', 'imageUrl': {'assetHash': 'c' * 64}}]}
        changes = workflow.review_changes_between(old, new)
        self.assertEqual([(c[2], c[4]) for c in changes], [('商品圖片', 'rice.png（已更換圖片：R1）')])
        self.assertEqual(workflow.review_changes_between(old, old), [])

    def test_a_blank_brand_row_pairs_with_the_unbranded_card_whatever_the_order(self):
        branded = {'type': 'product', 'id': 'branded', 'name': '餅乾', 'brand': '甲牌', 'price': '10', 'quantity': 1}
        plain = {'type': 'product', 'id': 'plain', 'name': '餅乾', 'price': '10', 'quantity': 1}
        rows = [{'name': '餅乾', 'brand': '', 'price': '10'}, {'name': '餅乾', 'brand': '甲牌', 'price': '10'}]
        for nodes in ([branded, plain], [plain, branded]):
            matched, _ = workflow.match_sheet_rows({'nodes': nodes, 'products': []}, rows, {'name', 'brand', 'price'})
            self.assertEqual({i: n['id'] for i, n in matched.items()}, {0: 'plain', 1: 'branded'})

    def test_a_wrong_library_picture_is_reported_even_when_the_printed_code_is_right(self):
        sheet = ('活動名稱,商品名稱,商品編號,Item_ID,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
                 '雙十一,米,R1,123,10,1,2026-11-20,2026-11-30,全線分店\n').encode()
        db = workflow.connect()
        with db:
            db.execute('INSERT INTO workflow_sheets VALUES(?,?,?,?,?,?)', ('c1', 's.csv', 'csv', sheet, 'buyer', workflow.now()))
        db.close()
        node = {'type': 'product', 'id': 'n', 'name': '米', 'price': '10', 'quantity': 1, 'productId': 'p', 'pictures': [{'productId': 'p', 'code': 'R1'}]}
        project = lambda item: {'campaign': {'name': '雙十一', 'start': '2026-11-20', 'end': '2026-11-30', 'stores': '全線分店'},
                                'nodes': [node], 'products': [{'id': 'p', 'externalId': item}]}
        self.assertEqual(workflow.sheet_mismatch('c1', project('123'), db=None), [])
        problems = workflow.sheet_mismatch('c1', project('999'))
        self.assertEqual(len(problems), 1)
        self.assertIn('Item_ID：海報為 999，活動表為 123', problems[0])

    def test_the_item_id_must_be_on_the_picture_printing_the_main_code(self):
        sheet = ('活動表名稱,商品名稱,商品編號,code2,Item_ID,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
                 '雙十一,米,R1,B2,123,10,1,2026-11-20,2026-11-30,全線分店\n').replace('活動表名稱', '活動名稱').encode()
        db = workflow.connect()
        with db:
            db.execute('INSERT INTO workflow_sheets VALUES(?,?,?,?,?,?)', ('c2', 's.csv', 'csv', sheet, 'buyer', workflow.now()))
        db.close()
        node = {'type': 'product', 'id': 'n', 'name': '米', 'price': '10', 'quantity': 1, 'productId': 'r',
                'pictures': [{'productId': 'r', 'code': 'R1'}, {'productId': 'b', 'code': 'B2'}]}
        project = lambda r_item, b_item: {'campaign': {'name': '雙十一', 'start': '2026-11-20', 'end': '2026-11-30', 'stores': '全線分店'},
                                          'nodes': [node], 'products': [{'id': 'r', 'externalId': r_item}, {'id': 'b', 'externalId': b_item}]}
        self.assertEqual(workflow.sheet_mismatch('c2', project('123', '456')), [])
        problems = workflow.sheet_mismatch('c2', project('999', '123'))              # 123 放到了 B2 的圖
        self.assertEqual(len(problems), 1)
        self.assertIn('Item_ID：海報為 999，活動表為 123', problems[0])

    def test_a_code_promoted_alone_and_in_a_bundle_pairs_whatever_the_order(self):
        single = {'type': 'product', 'id': 'single', 'name': '豆', 'price': '8', 'quantity': 1, 'productId': 'b', 'pictures': [{'productId': 'b', 'code': 'B2'}]}
        bundle = {'type': 'product', 'id': 'bundle', 'name': '米＋豆', 'price': '20', 'quantity': 1, 'productId': 'r',
                  'pictures': [{'productId': 'r', 'code': 'R1'}, {'productId': 'b', 'code': 'B2'}]}
        rows = [{'sku': 'B2', 'name': '豆', 'price': '8'}, {'sku': 'R1', 'code2': 'B2', 'name': '米＋豆', 'price': '20'}]
        for nodes in ([bundle, single], [single, bundle]):
            matched, _ = workflow.match_sheet_rows({'nodes': nodes, 'products': [{'id': 'r'}, {'id': 'b'}]}, rows)
            self.assertEqual({i: n['id'] for i, n in matched.items()}, {0: 'single', 1: 'bundle'})

    def test_two_bundles_with_the_same_codes_in_opposite_order_pair_whatever_the_order(self):
        card = lambda node_id, name, first, second: {'type': 'product', 'id': node_id, 'name': name, 'price': '20', 'quantity': 1,
                                                     'productId': first.lower(), 'pictures': [{'productId': first.lower(), 'code': first},
                                                                                              {'productId': second.lower(), 'code': second}]}
        rice, bean = card('rice', '米附贈豆', 'R1', 'B2'), card('bean', '豆附贈米', 'B2', 'R1')
        # 只調換卡內圖片的疊放層級（不改名稱及貨號）亦不影響配對
        rice_flipped, bean_flipped = card('rice', '米附贈豆', 'B2', 'R1'), card('bean', '豆附贈米', 'R1', 'B2')
        rows = [{'sku': 'R1', 'code2': 'B2', 'name': '米附贈豆', 'price': '20'}, {'sku': 'B2', 'code2': 'R1', 'name': '豆附贈米', 'price': '20'}]
        for nodes in ([rice, bean], [bean, rice], [rice_flipped, bean_flipped], [bean_flipped, rice_flipped]):
            matched, _ = workflow.match_sheet_rows({'nodes': nodes, 'products': [{'id': 'r1'}, {'id': 'b2'}]}, rows)
            self.assertEqual({i: n['id'] for i, n in matched.items()}, {0: 'rice', 1: 'bean'})

    def test_a3_sheet_writes_codes_in_sheet_order_whatever_the_picture_layering(self):
        import csv, io
        card = lambda first, second: {'type': 'product', 'id': 'n', 'name': '米附贈豆', 'price': '20', 'quantity': 1, 'groupCodes': ['R1', 'B2'],
                                      'pictures': [{'productId': first.lower(), 'code': first}, {'productId': second.lower(), 'code': second}]}
        rows = lambda node: list(csv.DictReader(io.StringIO(workflow.a3_sheet({'nodes': [node], 'products': []}).decode('utf-8-sig'))))
        self.assertEqual([(r['code'], r['code2']) for r in rows(card('R1', 'B2'))], [('R1', 'B2')])
        self.assertEqual(rows(card('R1', 'B2')), rows(card('B2', 'R1')))

    def test_the_final_excel_origin_falls_back_to_the_suggested_country_code(self):
        from backend.deliverables import origin_text
        self.assertEqual(origin_text({'originSuggested': 'es', 'originSuggestedName': ''}), '西班牙')
        self.assertEqual(origin_text({'originSuggested': 'es', 'originSuggestedName': '西班牙'}), '西班牙')
        self.assertEqual(origin_text({'origin': 'jp', 'originSuggestedName': '西班牙'}), '日本')        # 選了國旗只看國旗
        self.assertEqual(origin_text({}), '')

    def test_two_cards_sharing_a_code_pair_by_item_id_whatever_the_order(self):
        card = lambda node_id, asset: {'type': 'product', 'id': node_id, 'name': '餅乾', 'price': '10', 'quantity': 1, 'productId': asset,
                                       'pictures': [{'productId': asset, 'code': 'ABC'}]}
        a, b = card('a', 'pa'), card('b', 'pb')
        rows = [{'sku': 'ABC', 'productid': '101', 'name': '餅乾', 'price': '10'}, {'sku': 'ABC', 'productid': '202', 'name': '餅乾', 'price': '10'}]
        products = [{'id': 'pa', 'externalId': '101'}, {'id': 'pb', 'externalId': '202'}]
        for nodes in ([a, b], [b, a]):
            matched, _ = workflow.match_sheet_rows({'nodes': nodes, 'products': products}, rows)
            self.assertEqual({i: n['id'] for i, n in matched.items()}, {0: 'a', 1: 'b'})

    def test_an_a3_sheet_records_the_main_picture_item_id(self):
        import csv, io
        node = {'type': 'product', 'id': 'n', 'name': '米', 'price': '10', 'quantity': 1, 'productId': 'p', 'pictures': [{'productId': 'p', 'code': 'R1'}]}
        sheet = workflow.a3_sheet({'campaign': {'name': '雙十一', 'start': '2026-11-20', 'end': '2026-11-30', 'stores': '全線分店'},
                                   'nodes': [node], 'products': [{'id': 'p', 'externalId': '123'}]})
        [row] = list(csv.DictReader(io.StringIO(sheet.decode('utf-8-sig'))))
        self.assertEqual((row['code'], row['Item_ID']), ('R1', '123'))
        parsed = workflow.parse_campaign(sheet, 'csv', 10)['rows'][0]
        self.assertEqual(parsed['productid'], '123')

    def test_a_wrong_picture_for_the_second_item_in_an_a3_bundle_is_reported(self):
        import csv, io
        node = {'type': 'product', 'id': 'n', 'name': '米＋豆', 'price': '20', 'quantity': 1, 'groupCodes': ['R1', 'B2'], 'productId': 'r',
                'pictures': [{'productId': 'r', 'code': 'R1'}, {'productId': 'b', 'code': 'B2'}]}
        campaign = {'name': '雙十一', 'start': '2026-11-20', 'end': '2026-11-30', 'stores': '全線分店'}
        before = {'campaign': campaign, 'nodes': [node], 'products': [{'id': 'r', 'externalId': '123'}, {'id': 'b', 'externalId': '999'}]}
        sheet = workflow.a3_sheet(before)
        [row] = list(csv.DictReader(io.StringIO(sheet.decode('utf-8-sig'))))
        self.assertEqual((row['Item_ID'], row['Item_ID2']), ('123', '999'))
        db = workflow.connect()
        with db:
            db.execute('INSERT INTO workflow_sheets VALUES(?,?,?,?,?,?)', ('c3', 's.csv', 'csv', sheet, 'buyer', workflow.now()))
        db.close()
        self.assertEqual(workflow.sheet_mismatch('c3', before), [])
        after = {**before, 'products': [{'id': 'r', 'externalId': '123'}, {'id': 'b', 'externalId': '456'}]}   # 第二件換錯圖，保留 B2
        problems = workflow.sheet_mismatch('c3', after)
        self.assertEqual(len(problems), 1)
        self.assertIn('Item_ID（B2）：海報為 456，活動表為 999', problems[0])

    def test_the_a3_fingerprint_ignores_sheet_layout_changes_from_the_upgrade(self):
        old = b'code,code2,name,price2\nB2,R1,\xe7\xb1\xb3,\n'          # 舊版：按疊放次序寫貨號，沒有 Item_ID 欄
        new = b'code,code2,name,price2,Item_ID,Item_ID2\nR1,B2,\xe7\xb1\xb3,,123,999\n'
        self.assertEqual(workflow.derive_fingerprint('value', old, {}), workflow.derive_fingerprint('value', new, {}))
        changed = b'code,code2,name,price2\nR1,B2,\xe8\xb1\x86,\n'
        self.assertNotEqual(workflow.derive_fingerprint('value', old, {}), workflow.derive_fingerprint('value', changed, {}))


class SubmitRetryTests(IsolatedAuthTest):
    def test_a_retried_submit_after_a_lost_response_returns_the_task_already_created(self):
        buyer, _ = login('buyer')
        headers = {'Idempotency-Key': 'retry-0001-abcd'}
        first = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET, headers=headers).json()
        again = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET, headers=headers).json()
        self.assertEqual((again['campaign_id'], again['code'], again.get('existing')), (first['campaign_id'], first['code'], True))
        other = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET, headers={'Idempotency-Key': 'retry-0002-abcd'}).json()
        self.assertNotEqual(other['campaign_id'], first['campaign_id'])     # 另一次提交（另一份檔案）照常建立
        self.assertEqual(buyer.post('/api/workflow?filename=sheet.csv', content=SHEET, headers={'Idempotency-Key': 'bad key!'}).status_code, 422)
