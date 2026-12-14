"""Workflow locks and approvals against real archive saves (no mocked versions)."""
import io
import os
import time
import unittest
from unittest.mock import patch

from backend.app import app
from backend import notify
from backend.test_archives import payload, image_data
from backend.test_support import IsolatedAuthTest, authenticated_client
from backend.test_workflow import SHEET, login, mark_change


class LockBase(IsolatedAuthTest):
    def setUp(self):
        super().setUp()
        self.buyer, _ = login('buyer')
        self.designer, _ = login('designer')
        self.boss, _ = login('boss')
        self.cid = self.buyer.post('/api/workflow?filename=sheet.csv&final_approver=boss', content=SHEET).json()['campaign_id']
        self.data = payload()
        self.data.update(campaignId=self.cid, latestOnly=True, poster=image_data((1800, 2560))[0])
        # 海報的活動資料與任務的活動表（SHEET）相同，最終確認才會通過。
        self.data['project']['campaign'] = {'name': '雙十一至優價', 'start': '2026-11-20', 'end': '2026-11-30', 'stores': '全線分店'}

    def act(self, client, action, **extra):
        return client.post(f'/api/workflow/{self.cid}/action', json={'action': action, **extra})

    def replace_sheet(self, content, filename='v2.csv'):
        """製作開始後更換活動表：市場部退回 → 採購重新提交 → 市場部接手（由第一輪重新開始）。"""
        self.assertEqual(self.act(self.designer, 'return', comment='請更換活動表').json()['status'], 'returned')
        resubmitted = self.buyer.put(f'/api/workflow/{self.cid}/sheet?filename={filename}', content=content)
        self.assertEqual(resubmitted.status_code, 200, resubmitted.text)
        self.act(self.designer, 'claim')
        return self.buyer.get(f'/api/workflow/{self.cid}').json()

    def save(self, data=None, client=None):
        return (client or self.designer).post('/api/archives', json=data or self.data)

    def start_review(self):
        """市場部接手並按「完成海報，交採購確認」：進入第一輪採購確認（買手可核對）。"""
        if self.buyer.get(f'/api/workflow/{self.cid}').json()['status'] == 'submitted':
            self.assertEqual(self.act(self.designer, 'claim').status_code, 200)
        done = self.act(self.designer, 'confirm_round')
        self.assertEqual(done.status_code, 200, done.text)
        return done.json()

    def lock(self):
        """兩輪確認（市場部完成海報 → 組長 → 採購主管；本輪沒有修改不用市場部再確認）後交最終確認。"""
        self.assertEqual(self.save().status_code, 200)
        if self.buyer.get(f'/api/workflow/{self.cid}').json()['status'] == 'submitted':
            self.assertEqual(self.act(self.designer, 'claim').status_code, 200)
        admin = authenticated_client(app)
        for _ in range(8):
            done = self.act(admin, 'confirm_round')
            self.assertEqual(done.status_code, 200, done.text)
            if done.json()['status'] == 'final_review':
                return done.json()
        self.fail('兩輪確認後仍未交最終確認')



class WorkflowLockTests(LockBase):
    def test_review_actions_require_the_content_seen_by_the_editor(self):
        old = self.save().json()['contentDigest']
        self.data['project']['revision'] += 1
        self.data['project']['nodes'][0]['price'] = '40'
        current = self.save().json()['contentDigest']
        self.assertNotEqual(old, current)
        if self.buyer.get(f'/api/workflow/{self.cid}').json()['status'] == 'submitted':
            self.act(self.designer, 'claim')
        for client, action in [(self.designer, 'confirm_round'), (self.buyer, 'confirm_buyer')]:
            refused = self.act(client, action, seen=old)
            self.assertEqual(refused.status_code, 409, refused.text)
            self.assertEqual(refused.json()['detail']['code'], 'content_changed')
            accepted = self.act(client, action, seen=current)
            self.assertEqual(accepted.status_code, 200, accepted.text)

    def test_retired_actions_of_the_old_flow_are_refused(self):
        self.save()
        admin = authenticated_client(app)
        for action in ('submit_review', 'approve', 'request_changes'):
            refused = self.act(admin, action, comment='x')
            self.assertEqual(refused.status_code, 410, action)
            self.assertIn('舊流程', refused.json()['detail'])
        self.assertFalse({'submit_review', 'approve', 'request_changes'} & set(admin.get(f'/api/workflow/{self.cid}').json()['actions']))

    def test_final_approval_rejects_a_stale_preview_even_after_acknowledgement(self):
        self.lock()
        refused = self.act(self.boss, 'final_approve', seen='old', acknowledge=True)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()['detail']['code'], 'content_changed')
        item = self.boss.get(f'/api/workflow/{self.cid}').json()
        self.assertEqual(item['status'], 'final_review')
        accepted = self.act(self.boss, 'final_approve', seen=item['version']['contentDigest'], acknowledge=True)
        self.assertEqual(accepted.status_code, 200, accepted.text)

    def test_locked_poster_refuses_saves_whatever_the_id_spelling_and_versions_cannot_be_deleted(self):
        self.lock()
        for spelling in (self.cid, self.cid.upper(), '{' + self.cid + '}'):
            self.assertEqual(self.save({**self.data, 'campaignId': spelling}).status_code, 423, spelling)
        version = authenticated_client(app).get('/api/archives').json()[0]
        self.assertEqual(authenticated_client(app).delete(f"/api/archives/{version['id']}").status_code, 423)

    def test_final_reject_of_a_deadline_lock_is_not_relocked(self):
        self.save()
        self.act(self.buyer, 'set_final', finalApprover='boss', lockAt='2020-01-01T00:00:00Z')
        boss, _ = login('boss')
        self.assertEqual(boss.get(f'/api/workflow/{self.cid}').json()['status'], 'final_review')
        item = self.act(boss, 'final_reject', comment='價格要改').json()
        self.assertEqual((item['status'], item['lock_at']), ('revising', None))
        self.assertEqual(self.save().status_code, 200)

    def test_review_deadline_can_be_cleared(self):
        self.act(self.buyer, 'set_final', finalApprover='boss', lockAt='2030-01-01T00:00:00Z')
        self.assertTrue(self.buyer.get(f'/api/workflow/{self.cid}').json()['lock_at'])
        item = self.act(self.buyer, 'set_final', finalApprover='boss', lockAt='').json()
        self.assertIsNone(item['lock_at'])

    def test_unchanged_save_during_review_keeps_the_review(self):
        self.save()
        self.start_review()
        again = self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'reviewedRevision': 2}})
        self.assertEqual((again.status_code, again.json()['stored'], again.json()['reason']), (200, False, 'unchanged'))
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}').json()['progress']['current'], 'leads')   # 確認不作廢

    def test_reopened_poster_can_be_resubmitted_unchanged(self):
        self.lock()
        boss, _ = login('boss')
        self.act(boss, 'final_approve', acknowledge=True)
        self.assertEqual(self.act(self.designer, 'reopen', comment='門店要改').json()['status'], 'in_design')
        again = self.save()
        self.assertEqual(again.json()['reason'], 'unchanged')
        item = self.act(self.designer, 'confirm_round').json()          # 重新開啟後內容未改亦可再交採購確認
        self.assertEqual((item['status'], item['progress']['current']), ('in_design', 'leads'))

    def test_requested_changes_must_change_the_poster_before_confirming_again(self):
        self.lock()
        self.assertEqual(self.act(self.boss, 'final_reject', comment='價格要改 $18').json()['status'], 'revising')
        admin = authenticated_client(app)
        # regenerating the same poster (a new revision, same content and image) is not a change
        same = {**self.data, 'project': {**self.data['project'], 'revision': 2, 'reviewedRevision': 2}}
        self.assertEqual(self.save(same).json()['reason'], 'unchanged')
        self.assertEqual(self.act(admin, 'confirm_round').status_code, 409)
        changed = {**same, 'project': {**same['project'], 'revision': 3, 'nodes': [{**same['project']['nodes'][0], 'price': '18'}]}}
        self.assertTrue(self.save(changed).json()['stored'])
        self.assertEqual(self.act(admin, 'confirm_round').status_code, 200)

    def test_a_replaced_sheet_voids_the_round_and_the_old_poster_cannot_be_confirmed(self):
        admin = authenticated_client(app)
        self.assertEqual(self.save().status_code, 200)
        self.act(admin, 'confirm_round'); mark_change(self.cid, 1)            # 第一輪有修改
        for _ in range(3):                                                    # 完成第一輪
            self.assertEqual(self.act(admin, 'confirm_round').status_code, 200)
        self.act(admin, 'confirm_buyer')                                      # 第二輪直接由買手確認
        mark_change(self.cid, 2)                                              # 第二輪亦有修改：停在市場部確認
        self.act(admin, 'confirm_round')
        item = self.act(admin, 'confirm_round').json()                        # 第二輪：組長、主管已確認
        self.assertEqual((item['status'], item['progress']['current']), ('revising', 'marketing'))
        xmas = ('活動名稱,商品名稱,規格,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
                '聖誕至優價,新商品,1件,99,1,2026-12-20,2026-12-31,銅鑼灣店\n').encode()
        item = self.replace_sheet(xmas, 'xmas.csv')                           # 市場部退回 → 採購重新提交：由第一輪重新開始
        self.assertEqual((item['status'], item['name'], item['unchanged_since_review']), ('in_design', '聖誕至優價', True))
        self.assertEqual((item['progress']['round'], item['progress']['current']), (1, 'design'))   # 已有的確認全部作廢
        self.assertTrue(all(not p['done'] for p in item['progress']['stages'][0]['people']))
        refused = self.act(admin, 'confirm_round')
        self.assertEqual(refused.status_code, 409)                             # 舊海報不能確認
        self.assertIn('活動表已更換', refused.json()['detail'])
        self.assertEqual(self.act(admin, 'confirm_buyer').status_code, 409)
        # 只寫入 sheetImportedAt（「已核對，不需匯入」）：內容指紋改變，但海報仍是舊表 → 仍不可確認
        stamped = {**self.data, 'project': {**self.data['project'], 'revision': 2, 'sheetImportedAt': '2026-12-07T00:00:00Z'}}
        self.assertTrue(self.save(stamped).json()['stored'])
        refused = self.act(admin, 'confirm_round')
        self.assertEqual(refused.status_code, 409)
        self.assertIn('海報上沒有活動表商品「新商品」', refused.json()['detail'])
        xmas = {'name': '聖誕至優價', 'start': '2026-12-20', 'end': '2026-12-31', 'stores': '銅鑼灣店'}
        renamed = {**self.data, 'project': {**self.data['project'], 'revision': 3, 'campaign': xmas}}    # 只改活動資料，商品仍是舊的
        self.save(renamed)
        self.assertEqual(self.act(admin, 'confirm_round').status_code, 409)
        node = {**self.data['project']['nodes'][0], 'name': '新商品', 'spec': '1件', 'price': '99', 'quantity': 1}
        updated = {**self.data, 'project': {**self.data['project'], 'revision': 4, 'campaign': xmas, 'nodes': [node]}}
        self.assertTrue(self.save(updated).json()['stored'])                   # 市場部按新表修改
        for rnd, stage in (('1', 'design'), ('1', 'leads'), ('1', 'supervisor'), ('2', 'leads'), ('2', 'supervisor')):
            item = self.act(admin, 'confirm_round', round=rnd, stage=stage).json()   # 沒有修改：毋須市場部確認，但仍走第二輪
        self.assertEqual(item['status'], 'final_review')
        self.assertEqual(self.act(admin, 'final_approve').json()['status'], 'approved')
        from backend import deliverables
        from openpyxl import load_workbook
        with patch.object(deliverables, 'lookup_items', return_value={}):
            book = load_workbook(io.BytesIO(deliverables.final_excel(self.cid, {'code': item['code']})))
        cells = ' '.join(str(c.value) for row in book.active.iter_rows() for c in row if c.value is not None)
        self.assertIn('新商品', cells)                                          # 付印 Excel 是新表的商品
        self.assertNotIn('會員優惠', cells)

    def test_the_sheet_match_is_one_to_one_and_checks_extras_quantity_and_spec(self):
        admin = authenticated_client(app)
        self.save()
        sheet = ('活動名稱,商品名稱,規格,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
                 '新年優惠,米,1kg,10,1,2027-01-01,2027-01-10,全線分店\n新年優惠,米紙,1包,10,1,2027-01-01,2027-01-10,全線分店\n').encode()
        self.replace_sheet(sheet)
        base = self.data['project']['nodes'][0]
        campaign = {'name': '新年優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        card = lambda i, name, spec, **extra: {**base, 'id': f'n{i}', 'name': name, 'spec': spec, 'price': '10', 'quantity': 1, 'x': 40 + i * 250, **extra}
        revision = iter(range(2, 20))
        def poster(*nodes):
            self.assertEqual(self.save({**self.data, 'project': {**self.data['project'], 'revision': next(revision), 'campaign': campaign, 'nodes': list(nodes)}}).status_code, 200)
            return self.act(admin, 'confirm_round')
        refused = poster(card(0, '米紙', '1包'))                                      # 「米」不可借用「米紙」
        self.assertIn('海報上沒有活動表商品「米」', refused.json()['detail'])
        refused = poster(card(0, '米紙', '1包'), card(1, '米', '2kg', quantity=5))     # 件數、規格不同
        self.assertIn('優惠件數', refused.json()['detail']); self.assertIn('規格', refused.json()['detail'])
        refused = poster(card(0, '米紙', '1包'), card(1, '米', '1kg'), card(2, '商品A', ''))   # 多出活動表沒有的商品
        self.assertIn('多了活動表沒有的商品「商品A」', refused.json()['detail'])
        refused = poster(card(0, '米紙', '1包'), card(1, '大米', '1kg'))                # 名稱包含亦須相同
        self.assertIn('「米」名稱：海報為「大米」', refused.json()['detail'])
        refused = poster(card(0, '米紙', '1包'), card(1, '米', '1kg', price='20', price2='10', price2ProductId='rice', price2PictureId='b',
                                                        pictures=[{'id': 'a', 'productId': 'rice', 'x': 0, 'y': 0, 'w': .5, 'h': 1}, {'id': 'b', 'productId': 'rice', 'x': .5, 'y': 0, 'w': .5, 'h': 1}]))   # 不可用第二件售價頂替
        self.assertIn('「米」價錢：海報為 $10–$20，活動表為 $10', refused.json()['detail'])
        self.assertEqual(poster(card(0, '米紙', '1包'), card(1, '米', '1kg')).status_code, 200)   # 完全相符才解除

    def test_the_same_item_code_must_still_print_the_sheet_name(self):
        admin = authenticated_client(app)
        self.save()
        sheet = ('活動名稱,商品名稱,code,規格,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
                 '新年優惠,蘋果,ABC,1個,10,1,2027-01-01,2027-01-10,全線分店\n').encode()
        self.replace_sheet(sheet)
        node = {**self.data['project']['nodes'][0], 'name': '橙', 'spec': '1個', 'price': '10', 'quantity': 1, 'sku': 'ABC'}
        campaign = {'name': '新年優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': campaign, 'nodes': [node]}})
        refused = self.act(admin, 'confirm_round')
        self.assertEqual(refused.status_code, 409)
        self.assertIn('名稱：海報為「橙」，活動表為「蘋果」', refused.json()['detail'])

    def test_only_one_person_edits_at_a_time(self):
        from backend import workflow
        self.save()
        lock = self.designer.post(f'/api/workflow/{self.cid}/lock')
        self.assertEqual((lock.status_code, lock.json()['holder']), (200, '李設計'))
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}').json()['editLock']['holder'], '李設計')
        taken = self.buyer.post(f'/api/workflow/{self.cid}/lock')                          # 市場部正在編輯：買手只可查看
        self.assertEqual((taken.status_code, taken.json()['detail']['code']), (409, 'edit_locked'))
        refused = self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'nodes': [{**self.data['project']['nodes'][0], 'price': '30'}]}}, client=self.buyer)
        self.assertEqual((refused.status_code, refused.json()['detail']['code']), (423, 'edit_locked'))   # 他人編輯中不可保存
        self.assertEqual(self.designer.post(f'/api/workflow/{self.cid}/unlock').status_code, 200)        # 市場部離開
        self.assertEqual(self.buyer.post(f'/api/workflow/{self.cid}/lock').json()['holder'], '陳採購')
        db = workflow.connect()
        with db:   # 買手 5 分鐘沒有操作：鎖已逾時，市場部可接手
            db.execute("UPDATE edit_locks SET expires_at='2020-01-01T00:00:00+00:00' WHERE campaign_id=?", (self.cid,))
        db.close()
        self.assertEqual(self.designer.post(f'/api/workflow/{self.cid}/lock').json()['holder'], '李設計')

    def test_brand_original_price_and_origin_are_compared_too(self):
        admin = authenticated_client(app)
        self.save()
        sheet = ('活動名稱,品牌,商品名稱,規格,優惠總價,優惠件數,原價,產地,開始日期,結束日期,適用門店\n'
                 '紅酒優惠,品牌某某,紅酒,750ml,88,1,120,法國,2027-01-01,2027-01-10,全線分店\n').encode()
        self.replace_sheet(sheet)
        node = {**self.data['project']['nodes'][0], 'name': '紅酒', 'spec': '750ml', 'price': '88', 'quantity': 1}
        campaign = {'name': '紅酒優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': campaign, 'nodes': [node]}})
        detail = self.act(admin, 'confirm_round').json()['detail']
        for text in ('品牌：海報為「（空）」，活動表為「品牌某某」', '原價：海報為 （空），活動表為 $120', '產地：海報為「（沒有）」，活動表為「法國」'):
            self.assertIn(text, detail)
        fixed = {**node, 'brand': '品牌某某', 'originalPrice': '120', 'origin': 'fr', 'originName': '法國'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 3, 'campaign': campaign, 'nodes': [fixed]}})
        self.assertEqual(self.act(admin, 'confirm_round').status_code, 200)               # 三欄相同才解除

    def test_a_changed_second_item_original_price_is_caught(self):
        self.save()
        sheet = ('活動名稱,商品名稱,code,code2,規格,優惠總價,優惠件數,price2,原價,第二件原價,開始日期,結束日期,適用門店\n'
                 '雙件優惠,米／麵,R-1,N-2,各款,10,1,12,15,30,2027-01-01,2027-01-10,全線分店\n').encode()
        self.replace_sheet(sheet)
        pics = [{'id': 'a', 'productId': 'rice', 'x': 0, 'y': 0, 'w': .5, 'h': 1, 'code': 'R-1'}, {'id': 'b', 'productId': 'rice', 'x': .5, 'y': 0, 'w': .5, 'h': 1, 'code': 'N-2'}]
        node = {**self.data['project']['nodes'][0], 'name': '米／麵', 'spec': '各款', 'price': '10', 'price2': '12', 'quantity': 1, 'originalPrice': '15',
                'originalPrice2': '18', 'pictures': pics, 'price2ProductId': 'rice', 'price2PictureId': 'b', 'groupCodes': ['R-1', 'N-2']}
        campaign = {'name': '雙件優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': campaign, 'nodes': [node]}})
        item = self.buyer.get(f'/api/workflow/{self.cid}').json()
        self.assertTrue(item['sheet_pending'])                                            # 改一個無關欄位亦不會解除
        self.assertIn('第二件原價：海報為 $18，活動表為 $30', '；'.join(item['sheetMismatch']))
        compared = self.buyer.get(f'/api/workflow/{self.cid}/sheet-compare').json()
        self.assertEqual(compared['rows'][0]['originalPrice2'], '30')
        node.update(price2PictureId='a', price='12', price2='10', originalPrice='30', originalPrice2='15')
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 3, 'campaign': campaign, 'nodes': [node]}}).raise_for_status()
        self.assertFalse(self.buyer.get(f'/api/workflow/{self.cid}').json()['sheetMismatch'])

    def test_every_item_code_rounding_and_badge_are_compared(self):
        self.save()
        sheet = ('活動名稱,商品名稱,code,code2,規格,優惠總價,優惠件數,price2,原價,第二件原價,開始日期,結束日期,適用門店\n'
                 '雙件優惠,米／麵,R-1,N-9,各款,10,1,12,15,30,2027-01-01,2027-01-10,全線分店\n'
                 '雙件優惠,紙巾,P-1,,10包,10,3,,,,2027-01-01,2027-01-10,全線分店\n').encode()
        sheet = sheet.replace('適用門店\n'.encode(), '適用門店,平均價取整,促銷角標\n'.encode(), 1)
        sheet = sheet.replace('全線分店\n雙件'.encode(), '全線分店,,新\n雙件'.encode()).replace('全線分店\n'.encode(), '全線分店,整元,\n'.encode())
        self.replace_sheet(sheet)
        pics = [{'id': 'a', 'productId': 'rice', 'x': 0, 'y': 0, 'w': .5, 'h': 1, 'code': 'R-1'}, {'id': 'b', 'productId': 'rice', 'x': .5, 'y': 0, 'w': .5, 'h': 1, 'code': 'N-2'}]
        pair = {**self.data['project']['nodes'][0], 'name': '米／麵', 'spec': '各款', 'price': '10', 'price2': '12', 'quantity': 1, 'originalPrice': '15',
                'originalPrice2': '30', 'pictures': pics, 'price2ProductId': 'rice', 'price2PictureId': 'b', 'groupCodes': ['R-1', 'N-2']}
        tissue = {**self.data['project']['nodes'][0], 'id': 'tissue', 'x': 320, 'name': '紙巾', 'spec': '10包', 'price': '10', 'quantity': 3, 'sku': 'P-1'}
        campaign = {'name': '雙件優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': campaign, 'nodes': [pair, tissue]}})
        problems = '；'.join(self.buyer.get(f'/api/workflow/{self.cid}').json()['sheetMismatch'])
        self.assertIn('貨號：海報為 R-1、N-2，活動表為 N-9、R-1', problems)                    # 第二件貨號換了
        self.assertIn('平均價取整：海報為「一位小數」，活動表為「整元」', problems)
        self.assertIn('促銷角標：海報為「（沒有）」，活動表為「新」', problems)
        badge = {**self.data, 'project': {**self.data['project'], 'revision': 3, 'campaign': campaign, 'nodes': [{**pair, 'badge': '熱賣'}, tissue]}}
        self.save(badge)                                                                   # 只改角標：仍未相符
        self.assertTrue(self.buyer.get(f'/api/workflow/{self.cid}').json()['sheet_pending'])

    def test_a_cleared_code_column_means_the_poster_must_not_print_the_old_code(self):
        self.save()
        sheet = ('活動名稱,商品名稱,商品編號,規格,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
                 '米優惠,米,,1kg,20,1,2027-01-01,2027-01-10,全線分店\n').encode()
        self.replace_sheet(sheet)
        node = {**self.data['project']['nodes'][0], 'name': '米', 'spec': '1kg', 'price': '20', 'quantity': 1, 'sku': 'R-1'}
        campaign = {'name': '米優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': campaign, 'nodes': [node]}})
        item = self.buyer.get(f'/api/workflow/{self.cid}').json()
        self.assertTrue(item['sheet_pending'])                                            # 格子留空不可當作相符
        self.assertIn('貨號：海報為 R-1，活動表為 （空）', '；'.join(item['sheetMismatch']))

    def test_a_changed_category_a_cleared_hidden_origin_and_a_different_layout_are_caught(self):
        self.save()
        sheet = ('活動名稱,商品名稱,code,code2,規格,優惠總價,優惠件數,品類,產地,擺法,開始日期,結束日期,適用門店\n'
                 '米優惠,米／麵,R-1,N-2,1kg,20,1,急凍食品,,並排,2027-01-01,2027-01-10,全線分店\n').encode()
        self.replace_sheet(sheet)
        pics = [{'id': 'a', 'productId': 'rice', 'x': 0, 'y': 0, 'w': 1, 'h': .5, 'code': 'R-1'}, {'id': 'b', 'productId': 'rice', 'x': 0, 'y': .5, 'w': 1, 'h': .5, 'code': 'N-2'}]
        node = {**self.data['project']['nodes'][0], 'name': '米／麵', 'spec': '1kg', 'price': '20', 'quantity': 1, 'category': '朱古力',
                'originSuggested': 'fr', 'originSuggestedName': '法國', 'pictures': pics, 'pictureLayout': 'stack'}
        campaign = {'name': '米優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': campaign, 'nodes': [node]}})
        problems = '；'.join(self.buyer.get(f'/api/workflow/{self.cid}').json()['sheetMismatch'])
        for text in ('品類：海報為「朱古力」，活動表為「急凍食品」', '產地：海報為「法國」，活動表為「（空）」', '擺法：海報為「上下錯開」，活動表為「並排」'):
            self.assertIn(text, problems)
        fixed = {k: v for k, v in node.items() if k not in ('originSuggested', 'originSuggestedName')}
        fixed.update(category='急凍食品', pictureLayout='side')
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 3, 'campaign': campaign, 'nodes': [fixed]}})
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}').json()['sheetMismatch'], [])

    def test_swapped_paired_prices_a_replaced_flag_and_item_id_rows_are_compared(self):
        self.save()
        sheet = ('活動名稱,商品名稱,code,code2,規格,優惠總價,優惠件數,price2,產地,開始日期,結束日期,適用門店\n'
                 '雙件優惠,米／麵,A-1,B-2,各款,10,1,20,日本,2027-01-01,2027-01-10,全線分店\n').encode()
        self.replace_sheet(sheet)
        pics = [{'id': 'a', 'productId': 'rice', 'x': 0, 'y': 0, 'w': .5, 'h': 1, 'code': 'A-1'}, {'id': 'b', 'productId': 'rice', 'x': .5, 'y': 0, 'w': .5, 'h': 1, 'code': 'B-2'}]
        node = {**self.data['project']['nodes'][0], 'name': '米／麵', 'spec': '各款', 'price': '20', 'price2': '10', 'quantity': 1, 'pictures': pics,
                'price2ProductId': 'rice', 'price2PictureId': 'b', 'originSuggested': 'jp', 'originSuggestedName': '日本', 'origin': 'fr', 'originName': '法國'}
        campaign = {'name': '雙件優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': campaign, 'nodes': [node]}})
        problems = '；'.join(self.buyer.get(f'/api/workflow/{self.cid}').json()['sheetMismatch'])
        self.assertIn('兩件售價對調：海報為 A-1 $20、B-2 $10，活動表為 A-1 $10、B-2 $20', problems)
        self.assertIn('產地：海報為「法國」，活動表為「日本」', problems)                  # 背後記下的日本不算
        fixed = {**node, 'price': '10', 'price2': '20', 'origin': 'jp', 'originName': '日本'}
        self.save({**self.data, 'project': {**self.data['project'], 'revision': 3, 'campaign': campaign, 'nodes': [fixed]}})
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}').json()['sheetMismatch'], [])

    def test_a_row_with_only_an_item_id_matches_the_library_product(self):
        self.save()
        sheet = ('活動名稱,Item_ID,商品名稱,code,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'
                 '庫存優惠,123,,,20,1,2027-01-01,2027-01-10,全線分店\n').encode()
        self.replace_sheet(sheet)
        node = {**self.data['project']['nodes'][0], 'name': '商品庫名稱', 'price': '20', 'quantity': 1}
        node.pop('pictures', None)
        products = [{**a, 'externalId': '123'} if a.get('id') == node['productId'] else a for a in self.data['project']['products']]   # 圖片庫商品 Item_ID 123
        campaign = {'name': '庫存優惠', 'start': '2027-01-01', 'end': '2027-01-10', 'stores': '全線分店'}
        project = {**self.data['project'], 'revision': 2, 'campaign': campaign, 'nodes': [node], 'products': products}
        saved = self.save({**self.data, 'project': project})
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}').json()['sheetMismatch'], [])

    def test_a_wrong_end_date_is_stopped_at_the_confirm_stage_and_the_deadline_does_not_lock_it(self):
        admin = authenticated_client(app)
        wrong = {**self.data, 'project': {**self.data['project'], 'campaign': {**self.data['project']['campaign'], 'end': '2026-12-31'}}}
        self.save(wrong)
        refused = self.act(admin, 'confirm_round')
        self.assertEqual((refused.status_code, refused.json()['detail']['code']), (409, 'campaign_mismatch'))
        self.assertIn('結束日期', refused.json()['detail']['message'])
        mismatch = self.buyer.get(f'/api/workflow/{self.cid}').json()['sheetMismatch']
        self.assertIn('結束日期：海報為「2026-12-31」，任務為「2026-11-30」', mismatch)
        self.assertEqual(sum(line.startswith('結束日期') for line in mismatch), 1)          # 不重複列出
        self.act(self.buyer, 'set_final', finalApprover='boss', lockAt='2020-01-01T00:00:00Z')   # 審批截止已過
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}').json()['status'], 'in_design')   # 不會鎖死舊海報

    def test_an_unchanged_first_round_still_goes_through_the_second_round(self):
        admin = authenticated_client(app)
        self.save()
        for _ in range(3):
            item = self.act(admin, 'confirm_round').json()
        self.assertEqual((item['status'], item['progress']['round'], item['progress']['current']), ('revising', 2, 'leads'))
        for _ in range(2):
            item = self.act(admin, 'confirm_round').json()
        self.assertEqual((item['status'], item['progress']['round'], item['progress']['current']), ('final_review', 2, 'final'))

    def test_the_product_table_compares_each_product_with_the_sheet(self):
        node = self.data['project']['nodes'][0]
        self.save({**self.data, 'project': {**self.data['project'], 'nodes': [{**node, 'name': '商品A', 'spec': '100克', 'price': '20', 'quantity': 1}]}})
        compared = self.buyer.get(f'/api/workflow/{self.cid}/sheet-compare').json()
        self.assertEqual(compared['campaign']['name'], '雙十一至優價')
        self.assertEqual([(r['name'], r['price'], r['nodeId']) for r in compared['rows']], [('商品A', '20', 'node'), ('商品B', '36', None)])   # 商品B 未上海報
        self.assertEqual(compared['extras'], [])

    def test_a_resubmitted_sheet_restarts_round_one_and_voids_the_confirms(self):
        admin = authenticated_client(app)
        self.save()
        self.act(admin, 'confirm_round')
        item = self.replace_sheet(SHEET)
        self.assertEqual((item['status'], item['progress']['round'], item['progress']['current']), ('in_design', 1, 'design'))
        self.assertTrue(item['sheet_pending'])

    def test_opening_in_the_editor_is_not_an_edit(self):
        self.save()
        self.start_review()
        opened = {**self.data, 'poster': None, 'project': {**self.data['project'], 'revision': 2, 'reviewedRevision': None,
                  'parentArchiveId': 'x', 'history': [{'at': '2026-11-20T00:00:00Z', 'message': '匯入備份，需重新校對'}]}}
        saved = self.save(opened).json()
        self.assertEqual((saved['stored'], saved['reason'], bool(saved['poster_hash'])), (False, 'unchanged', True))
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}').json()['progress']['current'], 'leads')

    def test_a_fresh_preview_of_the_same_content_is_not_an_edit(self):
        self.lock()
        self.act(self.boss, 'final_reject', comment='價格要改')
        again = {**self.data, 'poster': image_data((1800, 2560), color='blue')[0],
                 'project': {**self.data['project'], 'revision': 2, 'reviewedRevision': 2}}
        saved = self.save(again).json()
        self.assertEqual((saved['stored'], saved['reason']), (True, 'poster'))   # thumbnail updated
        self.assertEqual(self.act(authenticated_client(app), 'confirm_round').status_code, 409)   # still the same content

    def test_the_sheet_cannot_be_replaced_once_the_poster_is_in_production(self):
        self.save()
        self.assertNotIn('resubmit', self.buyer.get(f'/api/workflow/{self.cid}').json()['actions'])
        refused = self.buyer.put(f'/api/workflow/{self.cid}/sheet?filename=v2.csv', content=SHEET.replace(b'2026-11-30', b'2026-12-05'))
        self.assertEqual(refused.status_code, 409)
        self.assertIn('退回採購', refused.json()['detail'])

    def test_sheet_replacement_before_any_poster_keeps_the_status_and_locked_posters_refuse_it(self):
        self.act(self.designer, 'claim')
        item = self.buyer.put(f'/api/workflow/{self.cid}/sheet?filename=v2.csv', content=SHEET).json()
        self.assertEqual(item['status'], 'in_design')               # nothing designed yet
        self.lock()
        self.assertEqual(self.buyer.put(f'/api/workflow/{self.cid}/sheet?filename=v3.csv', content=SHEET).status_code, 409)

    def test_malformed_action_bodies_are_rejected_not_crashed(self):
        self.assertEqual(self.buyer.post(f'/api/workflow/{self.cid}/action', content=b'[1,2]').status_code, 422)
        self.assertEqual(self.act(self.buyer, 'set_final', finalApprover=['boss']).status_code, 422)


class AdoptedCampaignTests(IsolatedAuthTest):
    def test_adopted_campaign_is_reviewed_by_purchasers_not_by_its_designer(self):
        designer, _ = login('designer')
        buyer, _ = login('buyer')
        data = payload()
        data['latestOnly'] = True
        data['poster'] = image_data((1800, 2560))[0]
        self.assertEqual(designer.post('/api/archives', json=data).status_code, 200)
        cid = data['campaignId']   # archived before any workflow row existed
        item = designer.post(f'/api/workflow/{cid}/action', json={'action': 'claim'}).json()
        item = designer.post(f'/api/workflow/{cid}/action', json={'action': 'confirm_round'}).json()   # 市場部完成海報
        self.assertEqual((item['status'], item['progress']['current']), ('in_design', 'leads'))
        refused = designer.post(f'/api/workflow/{cid}/action', json={'action': 'confirm_round'})
        self.assertEqual(refused.status_code, 409)                                       # 設計師不可代採購組長確認
        self.assertIn('review', buyer.get(f'/api/workflow/{cid}').json()['actions'])   # 由採購核對


class MailTests(unittest.TestCase):
    def test_subject_line_breaks_do_not_stop_delivery(self):
        sent = []

        class FakeSMTP:
            def __init__(self, *args, **kwargs): pass
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def starttls(self): pass
            def login(self, *args): pass
            def send_message(self, message): sent.append(message['Subject'])

        with patch.dict(os.environ, {'SMTP_HOST': 'mail.test', 'SMTP_TLS': 'false'}), patch.object(notify.smtplib, 'SMTP', FakeSMTP):
            notify.send(['a@corp.test'], '[海報] 雙十一\n至優價', 'body')
            for _ in range(50):   # delivered by the background mail thread
                if sent:
                    break
                time.sleep(.05)
        self.assertEqual(sent, ['[海報] 雙十一 至優價'])


if __name__ == '__main__':
    unittest.main()


class PurchaserReviewTests(LockBase):
    """採購核對模式：只可改文字／價錢及圖片，修改有記錄；意見可標在海報上。"""
    def review(self):
        self.save()
        self.start_review()
        return self.buyer.get(f'/api/workflow/{self.cid}').json()

    def test_reassigning_second_price_requires_fresh_signoff(self):
        node = self.data['project']['nodes'][0]
        node.update(price='10', price2='20', quantity=1, price2ProductId='rice', price2PictureId='b',
                    pictures=[{'id': k, 'code': k.upper(), 'productId': 'rice', 'x': i*.5, 'y': 0, 'w': .5, 'h': 1}
                              for i, k in enumerate('ab')])
        self.review()
        self.buyer.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': node['id']}).raise_for_status()
        node['price2PictureId'] = 'a'
        self.data['project']['revision'] = 2
        self.save().raise_for_status()
        review = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']
        self.assertEqual(review['products'][0]['signoffs'], [])
        self.assertIn('售價對應貨號', [c['field'] for c in review['changes']])

    def test_badge_rounding_and_strike_changes_are_logged_and_void_other_signoffs(self):
        item = self.review()
        node = {**self.data['project']['nodes'][0], 'badge': '新', 'averageRounding': 'integer', 'originalStrike': True, 'quantity': 2}
        self.save({**self.data, 'poster': None, 'project': {**self.data['project'], 'revision': 2, 'nodes': [node, *self.data['project']['nodes'][1:]]}})
        product = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products'][0]
        self.boss.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': product['id']})
        changed = {**node, 'badge': '熱賣', 'averageRounding': 'tenth', 'originalStrike': False}
        saved = self.save({**self.data, 'poster': None, 'project': {**self.data['project'], 'revision': 3, 'nodes': [changed, *self.data['project']['nodes'][1:]]}},
                          client=self.buyer)
        self.assertEqual(saved.status_code, 200, saved.text)
        item = self.buyer.get(f'/api/workflow/{self.cid}').json()
        changes = {(c['field'], c['before'], c['after']) for c in item['review']['changes']}
        self.assertTrue({('促銷角標', '新', '熱賣'), ('平均價取整', '整元', '一位小數'), ('原價刪除線', '是', '否')} <= changes, changes)
        self.assertEqual(item['review']['products'][0]['signoffs'], [])    # 採購經理的已核對須取消

    def test_buyer_saves_text_and_price_changes_and_they_are_logged(self):
        item = self.review()
        node = self.data['project']['nodes'][0]
        product = item['review']['products'][0]
        self.boss.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': product['id']})
        edited = {**self.data, 'poster': None, 'project': {**self.data['project'], 'revision': 2,
                  'nodes': [{**node, 'name': '新名稱', 'price': '18'}, *self.data['project']['nodes'][1:]]}}
        saved = self.save(edited, client=self.buyer)
        self.assertEqual(saved.status_code, 200, saved.text)
        item = self.buyer.get(f'/api/workflow/{self.cid}').json()
        self.assertEqual(item['status'], 'in_design')                      # 仍在第一輪核對中
        changes = {(c['field'], c['after'], c['actor']) for c in item['review']['changes']}
        self.assertTrue({('商品名稱', '新名稱', 'buyer'), ('優惠總價', '18', 'buyer')} <= changes)
        self.assertEqual(item['review']['products'][0]['signoffs'], [])    # 改過的商品須重新核對
        typed = {**edited, 'project': {**edited['project'], 'revision': 3, 'nodes': [{**node, 'name': '新名稱', 'price': '18.5'}, *self.data['project']['nodes'][1:]]}}
        self.assertEqual(self.save(typed, client=self.buyer).status_code, 200)
        prices = [c for c in self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['changes'] if c['field'] == '優惠總價']
        self.assertEqual([(c['before'], c['after']) for c in prices], [(str(node['price']), '18.5')])   # 連續輸入只留一行
        moved = {**edited, 'project': {**edited['project'], 'revision': 4, 'nodes': [{**node, 'x': node['x'] + 40}, *self.data['project']['nodes'][1:]]}}
        refused = self.save(moved, client=self.buyer)
        self.assertEqual(refused.status_code, 422)
        self.assertIn('不能移動', refused.json()['detail'])

    def test_an_item_code_change_is_logged(self):
        self.save({**self.data, 'project': {**self.data['project'], 'nodes': [{**self.data['project']['nodes'][0], 'sku': 'OLD-SKU'}]}})
        changed = {**self.data, 'poster': None, 'project': {**self.data['project'], 'revision': 2,
                   'nodes': [{**self.data['project']['nodes'][0], 'sku': 'NEW-SKU'}]}}
        self.assertTrue(self.save(changed).json()['stored'])
        changes = self.designer.get(f'/api/workflow/{self.cid}').json()['review']['changes']
        self.assertIn(('貨號', 'OLD-SKU', 'NEW-SKU'), [(c['field'], c['before'], c['after']) for c in changes])

    def test_signoff_rejects_the_previous_content_and_round(self):
        old = self.save().json()['contentDigest']
        self.data['project']['nodes'][0]['price'] = '22'
        self.data['project']['revision'] += 1
        current = self.save().json()['contentDigest']
        url = f'/api/workflow/{self.cid}/signoff'
        for seen, number in [(old, 1), (current, 2)]:
            response = self.buyer.post(url, json={'nodeId': 'node', 'seen': seen, 'round': number})
            self.assertEqual(response.status_code, 409, response.text)
        result = self.buyer.post(url, json={'nodeId': 'node', 'seen': current, 'round': 1})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertTrue(result.json()['allSigned'])
        stale = self.buyer.post(url, json={'nodeId': 'node', 'seen': old, 'round': 1, 'signed': False})
        self.assertEqual(stale.status_code, 409)
        self.assertTrue(self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['allSigned'])

    def test_buyers_sign_products_in_the_current_round(self):
        self.save()                                                          # 第一輪（review_round 仍是 0）
        product = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products'][0]
        signed = self.buyer.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': product['id']})
        self.assertEqual(signed.status_code, 200, signed.text)
        item = self.buyer.get(f'/api/workflow/{self.cid}').json()
        self.assertEqual((item['review']['round'], item['progress']['round']), (1, 1))     # 側欄與頂欄同一輪
        self.assertEqual(len(item['review']['products'][0]['signoffs']), 1)

    def test_image_only_products_are_checked_like_the_printed_excel(self):
        from backend.deliverables import product_entries
        node = self.data['project']['nodes'][0]
        project = {**self.data['project'], 'nodes': [node, {**node, 'id': 'pic', 'name': '只換圖商品', 'sku': 'IMG-9', 'imageOnly': True, 'x': 300}]}
        self.save({**self.data, 'project': project})
        review = self.designer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        excel = product_entries(project)
        self.assertEqual([(p['id'], p['slot']) for p in review], [(e['node']['id'], e['slot']) for e in excel])

    def test_a_confirm_for_content_that_was_since_updated_is_refused(self):
        admin = authenticated_client(app)
        seen = self.save().json()['contentDigest']                           # 買手開啟時的內容
        self.act(admin, 'confirm_round')                                     # 市場部完成海報
        changed = {**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': {**self.data['project']['campaign'], 'name': '剛改了'}}}
        latest = self.save(changed).json()['contentDigest']                  # 其他人之後更新了海報
        refused = self.act(self.buyer, 'confirm_buyer', seen=seen)
        self.assertEqual((refused.status_code, refused.json()['detail']['code']), (409, 'content_changed'))
        self.assertEqual(self.act(self.buyer, 'confirm_buyer', seen=latest).status_code, 200)

    def test_buyers_can_delete_products_but_not_other_elements(self):
        node = self.data['project']['nodes'][0]
        text = {'id': 'note', 'type': 'text', 'text': '活動說明', 'x': 10, 'y': 10, 'w': 200, 'h': 40}
        full = {**self.data['project'], 'nodes': [node, {**node, 'id': 'two', 'name': '麵', 'x': 300}, text]}
        self.save({**self.data, 'project': full})
        no_text = {**self.data, 'poster': None, 'project': {**full, 'revision': 2, 'nodes': [node, {**node, 'id': 'two', 'name': '麵', 'x': 300}]}}
        refused = self.save(no_text, client=self.buyer)
        self.assertEqual(refused.status_code, 422)
        self.assertIn('只可刪除商品', refused.json()['detail'])
        deleted = {**self.data, 'poster': None, 'project': {**full, 'revision': 2, 'nodes': [node, text]}}
        self.assertEqual(self.save(deleted, client=self.buyer).status_code, 200)
        changes = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['changes']
        self.assertIn(('麵', '刪除商品', 'buyer'), [(c['product'], c['field'], c['actor']) for c in changes])
        added = {**deleted, 'project': {**deleted['project'], 'revision': 3, 'nodes': [node, text, {**node, 'id': 'new', 'name': '新加的商品', 'x': 600}]}}
        refused = self.save(added, client=self.buyer)
        self.assertEqual(refused.status_code, 422)                                       # 不可新增商品（改用「更換商品」）
        self.assertIn('更換商品', refused.json()['detail'])

    def test_buyer_confirm_also_checks_the_products(self):
        admin = authenticated_client(app)
        self.save()
        self.act(admin, 'confirm_round')                                                  # 市場部完成海報
        item = self.act(self.buyer, 'confirm_buyer').json()
        self.assertEqual([len(p['signoffs']) for p in item['review']['products']], [1])   # 一次確認＝已核對該商品
        self.assertIn('核對 1 件商品', item['events'][0]['comment'])

    def test_buyer_can_save_only_once_production_starts(self):
        self.assertEqual(self.save(client=self.buyer).status_code, 409)   # 市場部未開始製作
        self.save()                                                          # 市場部保存＝開始製作（第一輪）
        self.assertEqual(self.save(client=self.buyer).status_code, 200)

    def test_comments_pinned_on_the_poster_and_resolved_by_marketing(self):
        self.review()
        created = self.buyer.post(f'/api/workflow/{self.cid}/comments', json={'x': .25, 'y': .5, 'text': '價錢字太細'}).json()
        self.assertEqual(self.buyer.post(f'/api/workflow/{self.cid}/comments', json={'x': 2, 'y': .5, 'text': 'x'}).status_code, 422)
        self.designer.post(f"/api/workflow/{self.cid}/comments/{created['id']}/resolve", json={})
        comment = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['comments'][0]
        self.assertEqual((comment['x'], comment['text'], comment['author_name'], comment['resolved_by_name']), (.25, '價錢字太細', '陳採購', '李設計'))


class DeletedArchiveTests(LockBase):
    def test_deleting_an_approved_posters_archive_cancels_the_task(self):
        self.lock()
        self.assertEqual(self.act(self.boss, 'final_approve', acknowledge=True).json()['status'], 'approved')
        admin = authenticated_client(app)
        self.assertEqual(admin.delete(f'/api/campaigns/{self.cid}').status_code, 200)
        item = self.designer.get(f'/api/workflow/{self.cid}').json()
        self.assertEqual(item['status'], 'cancelled')                      # 不再顯示「已批核」
        self.assertIn('存檔已刪除', item['events'][0]['comment'])
        self.assertNotIn('export', item['actions'])

class A3PaperBase(LockBase):
    """由 A2 選出的 A3 須為 A3 紙張（297 × 420 mm）：測試海報用 72 dpi 的 A3 頁面及相同像素的海報。"""
    def setUp(self):
        super().setUp()
        self.data['project']['page'] = {'width': 297, 'height': 420, 'unit': 'mm', 'dpi': 72}
        self.data['poster'] = image_data((842, 1191))[0]


class DeriveA3Tests(A3PaperBase):
    def test_products_picked_on_a_reviewed_a2_become_an_a3_that_skips_purchase_review(self):
        self.save()
        products = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        early = self.buyer.post(f'/api/workflow/{self.cid}/derive', json={'nodeIds': [products[0]['id']]})
        self.assertEqual(early.status_code, 409)                                     # A2 未完成核對
        self.lock()
        created = self.buyer.post(f'/api/workflow/{self.cid}/derive', json={'nodeIds': [products[0]['id']], 'theme': 'value'})
        self.assertEqual(created.status_code, 200, created.text)
        new = created.json()['campaign_id']
        item = self.designer.get(f'/api/workflow/{new}').json()
        self.assertEqual((item['status'], item['product_count'], item['review_round'], item['version']['products']), ('submitted', 1, 2, 1))
        self.assertTrue(item['name'].endswith('（A3）'))
        project = self.designer.get(f"/api/archives/{item['version']['versionId']}/project?refs=1").json()['project']
        self.assertEqual((project['pendingTheme'], [n['id'] for n in project['nodes']]), ('value', [products[0]['id']]))
        self.assertEqual(self.save({**self.data, 'campaignId': new, 'project': {**project, 'revision': 2, 'archiveCampaignId': new}}).status_code, 200)
        self.designer.post(f'/api/workflow/{new}/action', json={'action': 'claim'})
        a3 = self.designer.get(f'/api/workflow/{new}').json()
        self.assertEqual((a3['status'], (a3['progress'] or {}).get('current')), ('in_design', 'design'))
        laid = {**project, 'revision': 3, 'archiveCampaignId': new}
        tampered = {**laid, 'nodes': [{**laid['nodes'][0], 'price': '1', 'name': '已改名商品'}]}
        self.assertEqual(self.save({**self.data, 'campaignId': new, 'project': tampered}).status_code, 200)
        refused = self.designer.post(f'/api/workflow/{new}/action', json={'action': 'confirm_round'})
        self.assertEqual(refused.status_code, 409)                                                       # 排版不可改動已核對的商品
        self.assertIn('已改名商品', refused.json()['detail'])
        self.assertEqual(self.save({**self.data, 'campaignId': new, 'project': {**laid, 'revision': 4}}).status_code, 200)
        item = self.designer.post(f'/api/workflow/{new}/action', json={'action': 'confirm_round'}).json()   # 頁面上的「完成排版，交最終確認」
        self.assertEqual((item['status'], item['review_round']), ('final_review', 2))                       # 不再走採購確認
        self.assertEqual(item['final_approver_name'], '採購經理')                                         # 沿用 A2 的最終審批人
        self.assertEqual(item['progress']['current'], 'final')


    def test_an_a3_belongs_to_the_a2_activity_and_a_repeated_submit_reuses_the_task(self):
        from backend import materials, workflow
        activity = self.designer.post('/api/activities', json={'name': '1月友好BUY', 'start': '2027-01-01', 'end': '2027-01-31', 'materials': ['a2']}).json()
        db = workflow.connect()
        with db:
            db.execute("UPDATE workflow SET activity_id=?, activity_label='1月友好BUY · A2 海報 · 18 件' WHERE campaign_id=?", (activity['id'], self.cid))
        db.close()
        self.save(); self.lock()
        db = workflow.connect()
        with db:
            db.execute("UPDATE workflow SET status='approved' WHERE campaign_id=?", (self.cid,))
        db.close()
        products = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        body = {'nodeIds': [products[0]['id']], 'theme': 'value'}
        first = self.buyer.post(f'/api/workflow/{self.cid}/derive', json=body).json()
        again = self.buyer.post(f'/api/workflow/{self.cid}/derive', json=body).json()
        self.assertEqual((again['campaign_id'], again['code'], again.get('existing')), (first['campaign_id'], first['code'], True))   # 不多派一張
        self.assertEqual(sum(e['action'] == 'derive' for e in self.designer.get(f'/api/workflow/{self.cid}').json()['events']), 1)
        other = self.buyer.post(f'/api/workflow/{self.cid}/derive', json={**body, 'theme': 'member'}).json()
        self.assertNotEqual(other['campaign_id'], first['campaign_id'])                    # 換版式是另一張 A3
        item = self.designer.get(f"/api/workflow/{first['campaign_id']}").json()
        self.assertEqual((item['activity_id'], item['activity_label']), (activity['id'], '1月友好BUY · A3 至優價'))
        [a] = materials.processing_activities()
        self.assertEqual(sorted(t['status'] for t in a['tasks']), ['approved', 'submitted', 'submitted'])
        self.assertFalse(a['done'])                                                         # A3 仍待排版：活動未完成

    def test_a_changed_a2_derives_a_new_a3_and_pre_upgrade_a3s_are_still_reused(self):
        import json
        from backend import archives, workflow
        self.save(); self.lock()
        products = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        body = {'nodeIds': [products[0]['id']], 'theme': 'value'}
        first = self.buyer.post(f'/api/workflow/{self.cid}/derive', json=body).json()
        # 升級前建立的 A3 沒有指紋（或只有舊格式）：A2 內容、商品、版式都沒改，再選出仍沿用同一張。
        for legacy in (None, json.dumps(['value', body['nodeIds']])):
            db = workflow.connect()
            with db:
                db.execute('UPDATE workflow SET derive_key=? WHERE campaign_id=?', (legacy, first['campaign_id']))
            db.close()
            again = self.buyer.post(f'/api/workflow/{self.cid}/derive', json=body).json()
            self.assertEqual((again['campaign_id'], again.get('existing')), (first['campaign_id'], True))
        # A2 重新開啟改價（33 → 45）並再次批核：同一商品同一版式要建立新的 A3，帶新價錢。
        db = archives.connect()
        with db:
            row = db.execute('SELECT id, snapshot FROM versions WHERE campaign_id=?', (self.cid,)).fetchone()
            snapshot = json.loads(row['snapshot'])
            next(n for n in snapshot['nodes'] if n['id'] == products[0]['id'])['price'] = '45'
            db.execute('UPDATE versions SET snapshot=? WHERE id=?', (json.dumps(snapshot), row['id']))
        db.close()
        changed = self.buyer.post(f'/api/workflow/{self.cid}/derive', json=body).json()
        self.assertNotEqual(changed['campaign_id'], first['campaign_id'])
        self.assertFalse(changed.get('existing'))
        self.assertEqual(workflow.latest_project(changed['campaign_id'])['nodes'][0]['price'], '45')

    def test_a_failed_a3_save_leaves_no_empty_task(self):
        from unittest.mock import patch
        from backend import archives
        self.save(); self.lock()
        products = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        before = len(self.designer.get('/api/workflow?tab=processing').json()['items'])
        with patch.object(archives, 'save_version', side_effect=archives.HTTPException(503, '存檔失敗')):
            failed = self.buyer.post(f'/api/workflow/{self.cid}/derive', json={'nodeIds': [products[0]['id']], 'theme': 'value'})
        self.assertEqual(failed.status_code, 503)
        self.assertEqual(len(self.designer.get('/api/workflow?tab=processing').json()['items']), before)   # 沒有留下空任務
        self.assertFalse(any(e['action'] == 'derive' for e in self.designer.get(f'/api/workflow/{self.cid}').json()['events']))

    def derive_with(self, nodes, pictures):
        """A2 換成指定的商品卡（每張圖一個素材）並完成兩輪核對，再全部選出到 A3。"""
        image = self.data['project']['products'][0]['imageUrl']
        self.data['project'].update(nodes=nodes, products=[{'id': p, 'name': p, 'imageUrl': image} for p in pictures])
        self.save(); self.lock()
        return self.buyer.post(f'/api/workflow/{self.cid}/derive', json={'nodeIds': [n['id'] for n in nodes], 'theme': 'value'})

    def test_a3_sheet_keeps_category_origin_and_paired_price_owners_so_layout_passes(self):
        from backend import workflow
        base = {'type': 'product', 'quantity': 1, 'y': 200, 'w': 240, 'h': 300}
        drink = {**base, 'id': 'drink', 'x': 40, 'productId': 'cola', 'name': '可樂', 'price': '12', 'category': '飲品', 'origin': 'jp',
                 'brand': '可口', 'badge': '新', 'originalPrice': '15', 'originalPriceMax': '18', 'originalStrike': True,
                 'pictures': [{'id': 'pc', 'productId': 'cola', 'code': 'C1'}]}
        # B 圖移到 A 圖前面（圖片次序＝疊放次序）：A $10、B $20 仍按擁有第二件售價的圖寫入活動表。
        pair = {**base, 'id': 'pair', 'x': 400, 'productId': 'a', 'name': '雙拼', 'price': '10', 'price2': '20', 'originalPrice': '12',
                'originalPrice2': '25', 'price2ProductId': 'b', 'price2PictureId': 'pb', 'groupCodes': ['A', 'B'], 'category': '零食',
                'pictures': [{'id': 'pb', 'productId': 'b', 'code': 'B'}, {'id': 'pa', 'productId': 'a', 'code': 'A'}]}
        created = self.derive_with([drink, pair], ['cola', 'a', 'b'])
        self.assertEqual(created.status_code, 200, created.text)
        new = created.json()['campaign_id']
        self.assertEqual(workflow.sheet_mismatch(new), [])                                   # 品類、產地、兩件售價都與海報相同
        db = workflow.connect()
        try:
            sheet = workflow.parse_campaign(bytes(db.execute('SELECT data FROM workflow_sheets WHERE campaign_id=?', (new,)).fetchone()['data']), 'csv', 200)['rows']
        finally:
            db.close()
        self.assertEqual([(r.get('category'), r.get('sku'), r.get('price'), r.get('code2'), r.get('price2')) for r in sheet],
                         [('飲品', 'C1', '12', None, None), ('零食', 'A', '10', 'B', '20')])
        project = self.designer.get(f"/api/archives/{self.designer.get(f'/api/workflow/{new}').json()['version']['versionId']}/project?refs=1").json()['project']
        self.assertEqual(self.save({**self.data, 'campaignId': new, 'project': {**project, 'revision': 2, 'archiveCampaignId': new}}).status_code, 200)
        self.designer.post(f'/api/workflow/{new}/action', json={'action': 'claim'})
        done = self.designer.post(f'/api/workflow/{new}/action', json={'action': 'confirm_round'})
        self.assertEqual(done.status_code, 200, done.text)                                       # 未改動商品：完成排版不會誤報 409
        self.assertEqual(done.json()['status'], 'final_review')

    def test_a3_refuses_a_cell_with_more_codes_than_the_sheet_holds(self):
        base = {'type': 'product', 'quantity': 1, 'x': 40, 'y': 200, 'w': 240, 'h': 300}
        group = {**base, 'id': 'group', 'productId': 'A', 'name': '五款', 'price': '30', 'groupCodes': list('ABCDE'),
                 'pictures': [{'id': f'p{c}', 'productId': c, 'code': c} for c in 'ABCDE']}
        before = len(self.designer.get('/api/workflow?tab=processing').json()['items'])
        refused = self.derive_with([group], list('ABCDE'))
        self.assertEqual(refused.status_code, 422)
        self.assertIn('最多四個貨號', refused.json()['detail'])
        self.assertEqual(len(self.designer.get('/api/workflow?tab=processing').json()['items']), before)   # 沒有建立任務
        self.assertEqual(authenticated_client(app).get('/api/archives').json().__len__(), 1)              # 亦沒有 A3 版本

BUYERS_CSV = ('"username","display_name","role_codes","categories"\n'
              'buyer,陳採購,"PUR-01,PUR-TeamHead","PUR朱古力、PUR Team Head"\n'
              'other,另一買手,"PUR-16,PUR-19","PUR酒類、PUR冷凍, 急凍食品"\n').encode('utf-8-sig')


class BuyerCategoryTests(LockBase):
    """每件商品由負責其品類的買手核對（品類來自改價表 ItemInfo；買手品類來自 coi PUR- 角色）。"""
    def setUp(self):
        super().setUp()
        nodes = self.data['project']['nodes']
        nodes[0]['category'] = '朱古力'
        nodes.append({**nodes[0], 'id': 'node2', 'x': nodes[0]['x'] + 300, 'name': '三文魚', 'category': '急凍食品'})   # 角色名稱是「冷凍, 急凍食品」

    def test_fullwidth_punctuation_in_uploaded_roles_matches_the_product(self):
        content = BUYERS_CSV.decode('utf-8-sig').replace('冷凍, 急凍食品', '冷凍，急凍食品').replace('\n', '\r')
        response = authenticated_client(app).put('/api/buyers', content=content.encode())
        self.assertEqual(response.status_code, 200, response.text)
        self.save()
        product = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products'][1]
        self.assertEqual((product['role'], product['buyers']), ('PUR-19', ['另一買手']))

    def test_only_the_responsible_buyer_checks_a_product_and_unassigned_categories_are_open(self):
        from backend.test_support import authenticated_client
        from backend.app import app
        self.assertEqual(self.buyer.put('/api/buyers', content=BUYERS_CSV).status_code, 403)   # 只限管理員
        index = authenticated_client(app).put('/api/buyers', content=BUYERS_CSV).json()
        self.assertEqual((index['roles']['PUR-19'], [b['username'] for b in index['buyers']]), ('PUR冷凍, 急凍食品', ['buyer', 'other']))
        self.save()
        self.start_review()
        products = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products']
        chocolate = products[0]
        self.assertEqual((chocolate['role'], chocolate['buyers'], chocolate['mine']), ('PUR-01', ['陳採購'], True))
        frozen = products[1]
        self.assertEqual((frozen['role'], frozen['buyers'], frozen['mine']), ('PUR-19', ['另一買手'], False))
        refused = self.buyer.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': frozen['id']})
        self.assertEqual(refused.status_code, 403)
        self.assertIn('另一買手', refused.json()['detail'])
        # 採購主管可以簽，但不代替負責買手的核對
        self.assertEqual(self.boss.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': frozen['id']}).status_code, 200)
        boss_sign = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products'][1]
        self.assertEqual((boss_sign['signoffs'], len(boss_sign['otherSignoffs'])), ([], 1))
        self.assertEqual(self.buyer.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': chocolate['id']}).status_code, 200)
        other, _ = login('other')
        self.assertEqual(other.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': frozen['id']}).status_code, 200)
        frozen = self.buyer.get(f'/api/workflow/{self.cid}').json()['review']['products'][1]
        self.assertEqual([s['name'] for s in frozen['signoffs']], ['另一買手'])              # 負責買手的核對才計入


    def test_the_purchase_lead_and_supervisor_can_check_any_category_in_the_new_flow(self):
        from backend.test_support import authenticated_client
        from backend.app import app
        authenticated_client(app).put('/api/buyers', content=BUYERS_CSV)
        self.save()                                                                     # 新流程第一輪（不是舊的待採購審核）
        with patch.dict(os.environ, {'POSTER_PURCHASE_LEADS': 'buyer'}):
            frozen = self.buyer.get(f'/api/workflow/{self.cid}').json()
            self.assertTrue(frozen['canSignAll'])                                       # 頁面顯示「我已核對此商品」
            signed = self.buyer.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': frozen['review']['products'][1]['id']})
            self.assertEqual(signed.status_code, 200, signed.text)                      # 組長可核對其他品類
        self.assertTrue(self.boss.get(f'/api/workflow/{self.cid}').json()['canSignAll'])  # 採購主管亦可
        self.assertFalse(login('other')[0].get(f'/api/workflow/{self.cid}').json()['canSignAll'])


class RoundFlowTests(LockBase):
    """新流程：每輪 買手確認（記錄）→ 組長 → 採購主管 → 市場部；第二輪後交最終確認。"""
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, {'POSTER_PURCHASE_LEADS': 'other'})   # 測試帳號 other＝採購組長
        env.start(); self.addCleanup(env.stop)
        self.lead, _ = login('other')

    def progress(self, client=None):
        return (client or self.designer).get(f'/api/workflow/{self.cid}').json()

    def confirm(self, client, action='confirm_round'):
        response = self.act(client, action)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_two_rounds_of_confirmation_then_final_approval(self):
        self.assertEqual(self.act(self.designer, 'claim').json()['status'], 'in_design')
        self.assertEqual(self.save().status_code, 200)
        item = self.progress(self.buyer)
        self.assertEqual((item['statusName'], item['progress']['round'], item['progress']['current']), ('第一輪', 1, 'design'))
        self.assertNotIn('confirm_buyer', item['actions'])                                                  # 市場部未完成海報
        self.assertEqual(self.act(self.lead, 'confirm_round').status_code, 403)                            # 組長不可代市場部
        item = self.confirm(self.designer)                                                                  # 市場部完成海報（記錄）
        design = item['progress']['stages'][0]
        self.assertEqual((design['key'], design['done'], design['people'][0]['name']), ('design', True, '李設計'))
        item = self.progress(self.buyer)
        self.assertEqual(item['progress']['current'], 'leads')
        self.assertIn('confirm_buyer', item['actions']); self.assertNotIn('confirm_round', item['actions'])   # 一般買手只作記錄
        mark_change(self.cid, 1)                                                                            # 第一輪有修改：要市場部確認及第二輪
        self.assertIn('review', item['actions'])                                                            # 可進入編輯
        item = self.confirm(self.buyer, 'confirm_buyer')
        buyers = next(st for st in item['progress']['stages'] if st['key'] == 'buyers')
        self.assertEqual([(p['name'], p['done']) for p in buyers['people'] if p['done']], [('陳採購', True)])
        self.assertEqual(item['status'], 'in_design')                                                       # 記錄不改變狀態
        self.assertEqual(self.act(self.boss, 'confirm_round').status_code, 403)                            # 未到採購主管
        self.confirm(self.lead)                                                                             # 組長決定交採購主管
        self.confirm(self.boss)
        item = self.confirm(self.designer)                                                                  # 市場部確認 → 第二輪
        self.assertEqual((item['status'], item['statusName'], item['progress']['round']), ('revising', '第二輪', 2))
        self.assertEqual(item['progress']['current'], 'leads')                                              # 第二輪直接交買手確認
        design = item['progress']['stages'][0]
        self.assertEqual((design['done'], design['people'][0]['name']), (True, '李設計'))                  # 按第一輪市場部確認記錄
        self.confirm(self.lead)
        # 第二輪中途修改內容：組長的確認作廢，買手記錄保留
        self.confirm(self.buyer, 'confirm_buyer')
        changed = {**self.data, 'project': {**self.data['project'], 'revision': 2, 'campaign': {**self.data['project']['campaign'], 'name': '改了名'}}}
        self.assertEqual(self.save(changed).status_code, 200)
        item = self.progress()
        self.assertEqual(item['progress']['current'], 'leads')                                             # 市場部完成海報的記錄保留
        self.assertTrue(any(p['done'] for st in item['progress']['stages'] if st['key'] == 'buyers' for p in st['people']))
        for client in (self.lead, self.boss):                                                               # 第二輪沒有修改：毋須市場部確認
            item = self.confirm(client)
        self.assertEqual((item['status'], item['locked']), ('final_review', True))
        refused = self.act(self.boss, 'final_approve')                                 # 海報與活動表有差異：須核對後確認
        self.assertEqual((refused.status_code, refused.json()['detail']['code']), (409, 'sheet_differences'))
        self.assertTrue(refused.json()['detail']['differences'])
        item = self.act(self.boss, 'final_approve', acknowledge=True).json()
        self.assertEqual(item['status'], 'approved')
        self.assertIn('已核對與活動表的差異', item['events'][0]['comment'])

    def test_reopening_an_approved_poster_starts_round_one_from_scratch(self):
        admin = authenticated_client(app)
        self.save()
        self.act(admin, 'confirm_round'); mark_change(self.cid, 1)                       # 第一輪有修改
        for _ in range(5):                                                               # 第一輪餘下三步、第二輪（沒有修改）兩步
            self.assertEqual(self.act(admin, 'confirm_round').status_code, 200)
        self.assertEqual(self.act(admin, 'final_approve', acknowledge=True).json()['status'], 'approved')
        item = self.act(self.designer, 'reopen', comment='門店要改').json()
        self.assertEqual((item['status'], item['progress']['round'], item['progress']['current']), ('in_design', 1, 'design'))
        self.assertFalse(any(st['done'] for st in item['progress']['stages'] if st['key'] != 'buyers'))
        self.act(admin, 'confirm_round'); mark_change(self.cid, 1)
        for _ in range(3):
            item = self.act(admin, 'confirm_round').json()
        self.assertEqual((item['status'], item['progress']['round'], item['progress']['current']), ('revising', 2, 'leads'))   # 第二輪亦重新確認

    def test_lead_and_supervisor_send_it_back_to_the_buyers_with_a_comment(self):
        self.save()
        self.confirm(self.designer)                                                      # 市場部完成海報
        self.confirm(self.buyer, 'confirm_buyer')
        product = self.progress(self.buyer)['review']['products'][0]
        self.buyer.post(f'/api/workflow/{self.cid}/signoff', json={'nodeId': product['id']})
        self.assertNotIn('send_back', self.progress(self.buyer)['actions'])               # 一般買手不可退回
        self.assertIn('send_back', self.progress(self.lead)['actions'])
        self.assertEqual(self.act(self.lead, 'send_back').status_code, 422)               # 須寫意見
        item = self.act(self.lead, 'send_back', comment='米的價錢應為 $30', round='1', stage='leads').json()
        self.assertEqual((item['status'], item['progress']['current']), ('in_design', 'buyers'))   # 回到買手
        self.assertEqual(item['progress']['stages'][0]['done'], True)                    # 市場部完成海報保留
        buyers = next(st for st in item['progress']['stages'] if st['key'] == 'buyers')
        self.assertFalse(any(p['done'] for p in buyers['people']))                       # 買手須重新確認
        self.assertEqual(item['review']['products'][0]['signoffs'], [])
        self.assertIn('米的價錢應為 $30', self.progress(self.buyer)['feedback']['comment'])
        lead = self.progress(self.lead)
        self.assertEqual(lead['progress']['current'], 'buyers')                         # 須買手重新確認
        self.assertNotIn('confirm_round', lead['actions'])
        refused = self.act(self.lead, 'confirm_round')                                   # 組長不能直接再確認同一張海報
        self.assertEqual(refused.status_code, 409)
        self.assertIn('須由買手', refused.json()['detail'])
        self.assertNotIn('confirm_buyer', lead['actions'])                               # 組長不可代買手確認
        self.assertEqual(self.act(self.lead, 'confirm_buyer').status_code, 403)
        unchanged = self.act(self.buyer, 'confirm_buyer')                                 # 內容未按意見修改
        self.assertEqual((unchanged.status_code, unchanged.json()['detail']['code']), (409, 'unchanged_after_send_back'))
        item = self.act(self.buyer, 'confirm_buyer', comment='已核對，價錢正確').json()
        self.assertIn('退回後未修改內容，原因：已核對，價錢正確', item['events'][0]['comment'])
        self.confirm(self.lead)
        self.assertIn('send_back', self.progress(self.boss)['actions'])                  # 採購主管亦可退回
        item = self.act(self.boss, 'send_back', comment='圖片不對').json()
        self.assertEqual(item['progress']['current'], 'buyers')                          # 回到買手，再由組長確認
        changed = {**self.data, 'project': {**self.data['project'], 'revision': 2, 'nodes': [{**self.data['project']['nodes'][0], 'price': '30'}]}}
        self.assertEqual(self.save(changed, client=self.buyer).status_code, 200)         # 買手按意見修改
        self.confirm(self.buyer, 'confirm_buyer')
        self.assertIn('圖片不對', self.progress(self.buyer)['feedback']['comment'])
        self.confirm(self.lead)                                                          # 組長重新確認後不再顯示退回意見
        self.assertIsNone(self.progress(self.buyer)['feedback'])

    def test_send_back_emails_only_the_chosen_buyers(self):
        from backend import auth, workflow
        with auth.database() as db:
            db.execute("UPDATE known_users SET email=username||'@corp.test'")
        self.save()
        self.confirm(self.designer)
        self.assertEqual(self.buyer.get(f'/api/workflow/{self.cid}/send-back-recipients').status_code, 403)   # 一般買手不可退回
        buyers = self.lead.get(f'/api/workflow/{self.cid}/send-back-recipients').json()['buyers']
        self.assertIn(('陳採購', 'buyer@corp.test'), [(b['name'], b['email']) for b in buyers])
        sent = []
        with patch.dict(os.environ, {'SMTP_HOST': 'mail.test'}), patch.object(workflow.notify, 'send', side_effect=lambda to, subject, body: sent.append((to, subject, body))):
            item = self.act(self.lead, 'send_back', comment='價錢應為 $18', recipients=['buyer@corp.test', 'outsider@evil.test']).json()
        self.assertEqual(item['progress']['current'], 'buyers')
        mail = next(m for m in sent if '退回買手修改' in m[1])
        self.assertEqual(mail[0], ['buyer@corp.test'])                                    # 只發給所選、且在買手名單內的
        self.assertIn('價錢應為 $18', mail[2])

    def test_buyers_can_edit_text_once_production_starts(self):
        self.assertEqual(self.save(client=self.buyer).status_code, 409)                 # 未開始製作
        self.act(self.designer, 'claim'); self.assertEqual(self.save().status_code, 200)
        edited = {**self.data, 'project': {**self.data['project'], 'revision': 2}}
        edited['project']['nodes'] = [{**edited['project']['nodes'][0], 'price': '40'}]
        self.assertEqual(self.save(edited, client=self.buyer).status_code, 200)
        changes = self.progress()['review']['changes']
        self.assertEqual((changes[0]['actor_name'], changes[0]['after']), ('陳採購', '40'))


COI_CSV = ('"username","display_name","role_codes","categories"\n'
           'kunyang,Kun Yang,"PUR-05,PUR-27","PUR餅乾及糕點、PUR China"\n'
           'kellylau,Kelly Lau,"PUR-03,PUR-09","PUR乾果、PUR蜜糖及麵包醬"\n'
           'patrickchan,Patrick Chan,"PUR-01,PUR-02","PUR朱古力、PUR糖果及甜點"\n'
           'carolso,Carol So,"PUR-03,PUR-TeamHead","PUR乾果、PUR Team Head"\n'
           'venusng,Venus Ng,"PUR-11,PUR-12","PUR食用油, 罐頭、PUR麵條, 意大利粉及米"\n').encode('utf-8-sig')


class RosterTests(LockBase):
    """coi 買手名單：組長（kunyang、kellylau）及採購主管有各自的步驟，不列入買手確認；顯示名稱取自名單。"""
    def test_buyer_list_and_lead_names_come_from_the_coi_list(self):
        env = patch.dict(os.environ, {'POSTER_PURCHASE_SUPERVISORS': 'patrickchan'})
        env.start(); self.addCleanup(env.stop)
        os.environ.pop('POSTER_PURCHASE_LEADS', None)                      # 使用預設 kunyang、kellylau
        self.assertEqual(authenticated_client(app).put('/api/buyers', content=COI_CSV).status_code, 200)
        self.act(self.designer, 'claim'); self.save()
        stages = {st['key']: st for st in self.designer.get(f'/api/workflow/{self.cid}').json()['progress']['stages']}
        names = [p['name'] for p in stages['buyers']['people']]
        self.assertIn('Carol So', names); self.assertIn('Venus Ng', names); self.assertIn('陳採購', names)   # 名單＋登入過的採購
        for own in ('Kun Yang', 'Kelly Lau', 'Patrick Chan'):
            self.assertNotIn(own, names)
        self.assertEqual([p['name'] for p in stages['leads']['people']], ['Kun Yang', 'Kelly Lau'])
        self.assertEqual([p['name'] for p in stages['supervisor']['people']], ['Patrick Chan'])
