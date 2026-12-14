import io
import json
import zipfile
from unittest.mock import patch

from openpyxl import load_workbook

from backend import archives, deliverables
from backend.test_support import IsolatedAuthTest
from backend.test_workflow import login, SHEET

A, B = 'a' * 64, 'b' * 64
PROJECT = {'campaign': {'name': '友好BUY', 'start': '2026-12-01', 'end': '2026-12-07', 'stores': '全港分店'},
           'products': [{'id': 'p1', 'name': '橄欖油', 'sku': 'OL-1', 'filename': 'OL-1_front.png', 'imageUrl': {'assetHash': A}},
                        {'id': 'p2', 'name': '薯片', 'sku': 'CS-2', 'filename': 'CS-2.png', 'imageUrl': {'assetHash': B}}],
           'nodes': [{'id': 'n2', 'type': 'product', 'productId': 'p2', 'name': '薯片', 'spec': '102g', 'sku': 'CS-2'},
                     {'id': 't', 'type': 'text', 'text': '標題'},
                     {'id': 'n1', 'type': 'product', 'productId': 'p1', 'name': '特級橄欖油', 'spec': '500ml', 'sku': 'OL-1',
                      'origin': 'es', 'originName': '西班牙'}]}


class DeliverableTests(IsolatedAuthTest):
    def save(self, campaign_id):
        db = archives.connect()
        with db:
            db.execute("INSERT INTO assets VALUES(?,?,?)", (A, 'image/png', b'png-a'))
            db.execute("INSERT INTO assets VALUES(?,?,?)", (B, 'image/png', b'png-b'))
            db.execute("INSERT INTO versions(id,campaign_id,sequence,revision,name,created_at,digest,snapshot) VALUES('v1',?,1,1,'x','2026-12-01','d',?)",
                       (campaign_id, json.dumps(PROJECT)))
        db.close()

    def test_zip_and_final_excel_follow_slot_order_with_codes_barcodes_and_flags(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.save(cid)
        self.assertEqual(buyer.get(f'/api/workflow/{cid}/images.zip').status_code, 403)
        response = designer.get(f'/api/workflow/{cid}/images.zip')
        self.assertEqual(response.status_code, 200)
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            self.assertEqual(archive.namelist(), ['01_CS-2.png', '02_OL-1_front.png'])
            self.assertEqual(archive.read('02_OL-1_front.png'), b'png-a')
        with patch.object(deliverables, 'lookup_items', return_value={'1': {'code': 'OL-1', 'name': '', 'barcodes': ['0084100001']}}):
            response = designer.get(f'/api/workflow/{cid}/final.xlsx')
        book = load_workbook(io.BytesIO(response.content))
        self.assertIn('CS-2', dict(book['活動資料'].values)['條碼'])
        sheet = book['最終確認版']
        rows = [[c.value for c in r] for r in sheet.iter_rows(min_row=2)]
        self.assertEqual(rows[0][:4], [1, '薯片', '102g', 'CS-2'])
        self.assertEqual(rows[1][3:8], ['OL-1', '0084100001', 'OL-1_front.png', 'POP-5100', '西班牙'])

    def test_complete_excel_links_prices_to_photos_and_keeps_precise_bundle_total(self):
        project = {'products': [{'id': 'p', 'name': '咖啡', 'externalId': '0007'}], 'nodes': [
            {'type': 'product', 'brand': 'ABC', 'name': 'ABC 咖啡', 'spec': '250ml', 'price': '10', 'price2': '12.50',
             'originalPrice': '16', 'originalPrice2': '19.90', 'price2PictureId': 'b', 'price2ProductId': 'p',
             'pictures': [{'id': pic, 'code': pic, 'productId': 'p'} for pic in 'ba']},
            {'type': 'product', 'brand': 'DEF', 'name': '果汁', 'spec': '1L', 'price': '10', 'quantity': 3,
             'originalPrice': '5', 'originalPriceMax': '6', 'badge': '新', 'productId': 'p'}]}
        with patch.object(deliverables, 'latest_snapshot', return_value=project), patch.object(deliverables, 'lookup_items', return_value={}):
            sheet = load_workbook(io.BytesIO(deliverables.final_excel('x', {'pop_code': 'POP-4515_A3'}))).active
        rows = [dict(zip(deliverables.HEADERS, row)) for row in list(sheet.values)[1:]]
        self.assertEqual([r['優惠總價'] for r in rows], [12.5, 10, 10])
        self.assertEqual([r['原價'] for r in rows], [19.9, 16, 5])
        self.assertEqual(rows[0]['完整商品名稱'], 'ABC 咖啡 250ml')
        self.assertEqual(rows[0]['Item_ID'], '0007')
        self.assertEqual(rows[0]['POP Code'], 'POP-4515_A3')
        self.assertEqual(rows[2]['完整商品名稱'], 'DEF 果汁 1L')
        self.assertEqual((rows[2]['優惠件數'], rows[2]['每件售價（海報）'], rows[2]['原價上限']), (3, 3.3, 6))

    def test_final_excel_still_downloads_when_pos_is_not_configured(self):
        buyer, _ = login('buyer')
        designer, _ = login('designer')
        cid = buyer.post('/api/workflow?filename=sheet.csv', content=SHEET).json()['campaign_id']
        self.save(cid)
        response = designer.get(f'/api/workflow/{cid}/final.xlsx')
        self.assertEqual(response.status_code, 200)
        info = {r[0].value: r[1].value for r in load_workbook(io.BytesIO(response.content))['活動資料'].iter_rows()}
        self.assertIn('未能從 POS 帶出', info['條碼'])


class DeliverableGroupTests(IsolatedAuthTest):
    """組合商品：兩張不同圖片同名、本地圖片沒有 SKU、調換圖片次序。"""
    C, D = 'c' * 64, 'd' * 64

    def test_same_named_pictures_are_all_zipped_and_codes_follow_each_picture(self):
        project = {'campaign': PROJECT['campaign'],
                   'products': [{'id': 'pa', 'name': 'A', 'filename': 'front.png', 'imageUrl': {'assetHash': self.C}},
                                {'id': 'pb', 'name': 'B', 'filename': 'front.png', 'imageUrl': {'assetHash': self.D}}],
                   # 圖片已調換次序：B 在前；編號記在各自的圖片上
                   'nodes': [{'id': 'n', 'type': 'product', 'productId': 'pa', 'name': 'A／B', 'groupCodes': ['A-1', 'B-2'],
                              'pictures': [{'id': 'x2', 'productId': 'pb', 'code': 'B-2'}, {'id': 'x1', 'productId': 'pa', 'code': 'A-1'}]}]}
        db = archives.connect()
        with db:
            db.execute("INSERT INTO assets VALUES(?,?,?)", (self.C, 'image/png', b'png-c'))
            db.execute("INSERT INTO assets VALUES(?,?,?)", (self.D, 'image/png', b'png-d'))
            db.execute("INSERT INTO versions(id,campaign_id,sequence,revision,name,created_at,digest,snapshot) VALUES('v1','c1',1,1,'x','2026-12-01','d',?)",
                       (json.dumps(project),))
        db.close()
        with zipfile.ZipFile(io.BytesIO(deliverables.images_zip('c1'))) as archive:
            self.assertEqual(sorted(archive.namelist()), ['01_front-2.png', '01_front.png'])   # 兩張都在
            self.assertEqual({archive.read(n) for n in archive.namelist()}, {b'png-c', b'png-d'})
        entries = deliverables.product_entries(project)
        self.assertEqual([(e['code'], e['file']) for e in entries], [('B-2', 'front.png'), ('A-1', 'front-2.png')])

    def test_older_saves_without_picture_codes_match_by_main_and_second_price_picture(self):
        node = {'type': 'product', 'productId': 'pa', 'sku': 'A-1', 'groupCodes': ['A-1', 'B-2'], 'price2ProductId': 'pb',
                'pictures': [{'productId': 'pb'}, {'productId': 'pa'}]}
        project = {'products': [{'id': 'pa', 'filename': 'a.png'}, {'id': 'pb', 'filename': 'b.png'}], 'nodes': [node]}
        self.assertEqual([e['code'] for e in deliverables.product_entries(project)], ['B-2', 'A-1'])


class FormulaTextTests(IsolatedAuthTest):
    def test_text_starting_with_an_equals_sign_is_kept_as_text(self):
        project = {'campaign': {'name': '=HYPERLINK("x")', 'start': '2026-12-01', 'end': '2026-12-07', 'stores': 'A'},
                   'products': [{'id': 'p', 'filename': 'p.png'}],
                   'nodes': [{'type': 'product', 'productId': 'p', 'name': '=2+2', 'spec': '=A1', 'sku': '#N/A'}]}
        db = archives.connect()
        with db:
            db.execute("INSERT INTO versions(id,campaign_id,sequence,revision,name,created_at,digest,snapshot) VALUES('v9','c9',1,1,'x','2026-12-01','d',?)", (json.dumps(project),))
        db.close()
        with patch.object(deliverables, 'lookup_items', return_value={}):
            book = load_workbook(io.BytesIO(deliverables.final_excel('c9', {'code': 'P1'})))
        row = [c for c in book['最終確認版'][2]]
        self.assertEqual((row[1].value, row[1].data_type, row[2].value), ('=2+2', 's', '=A1'))
        self.assertEqual(book['活動資料']['B3'].data_type, 's')
        self.assertEqual((row[3].value, row[3].data_type), ('#N/A', 's'))

    def test_picture_names_differing_only_in_case_do_not_overwrite_each_other(self):
        project = {'products': [{'id': 'pa', 'filename': 'Front.png', 'imageUrl': {'assetHash': 'c' * 64}},
                                {'id': 'pb', 'filename': 'front.png', 'imageUrl': {'assetHash': 'd' * 64}}],
                   'nodes': [{'id': 'n', 'type': 'product', 'productId': 'pa', 'name': 'A／B',
                              'pictures': [{'productId': 'pa', 'code': 'A-1'}, {'productId': 'pb', 'code': 'B-2'}]}]}
        files = [e['file'] for e in deliverables.product_entries(project)]
        self.assertEqual(files, ['Front.png', 'front-2.png'])
        self.assertEqual(len({f.casefold() for f in files}), 2)   # 不分大小寫的檔案系統解壓亦是兩個檔案

    def test_picture_names_written_in_different_unicode_forms_do_not_overwrite_each_other(self):
        import unicodedata
        composed, decomposed = unicodedata.normalize('NFC', 'Café.png'), unicodedata.normalize('NFD', 'Café.png')
        project = {'products': [{'id': 'pa', 'filename': composed, 'imageUrl': {'assetHash': 'c' * 64}},
                                {'id': 'pb', 'filename': decomposed, 'imageUrl': {'assetHash': 'd' * 64}}],
                   'nodes': [{'id': 'n', 'type': 'product', 'productId': 'pa', 'name': 'A／B',
                              'pictures': [{'productId': 'pa', 'code': 'A-1'}, {'productId': 'pb', 'code': 'B-2'}]}]}
        files = [e['file'] for e in deliverables.product_entries(project)]
        self.assertEqual(len({unicodedata.normalize('NFC', f).casefold() for f in files}), 2)
        self.assertEqual(files[0], composed)

    def test_long_chinese_filenames_can_be_extracted_and_match_excel(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        name = '進口朱古力' * 20
        project = {'products': [{'id': key, 'filename': name + key + '.jpg', 'imageUrl': {'assetHash': key * 64}}
                                for key in ('a', 'b')],
                   'nodes': [{'type': 'product', 'pictures': [{'productId': 'a'}, {'productId': 'b'}]}]}
        db = archives.connect()
        try:
            with db:
                for key in ('a', 'b'):
                    db.execute('INSERT INTO assets VALUES(?,?,?)', (key * 64, 'image/png', key.encode()))
                db.execute("INSERT INTO versions(id,campaign_id,sequence,revision,name,created_at,digest,snapshot) VALUES('v1','c1',1,1,'x','2026-12-01','d',?)",
                           (json.dumps(project),))
        finally:
            db.close()
        book = load_workbook(io.BytesIO(deliverables.final_excel('c1', {})))
        names = ['01_' + row[5].value for row in list(book['最終確認版'].rows)[1:]]
        with zipfile.ZipFile(io.BytesIO(deliverables.images_zip('c1'))) as archive, TemporaryDirectory() as output:
            self.assertEqual(archive.namelist(), names)
            self.assertTrue(all(len(name.encode()) <= 255 and name.endswith('.png') for name in names))
            archive.extractall(output)
            self.assertEqual({path.read_bytes() for path in Path(output).iterdir()}, {b'a', b'b'})
