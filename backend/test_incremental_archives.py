import copy
import hashlib
from unittest.mock import patch
from fastapi.testclient import TestClient
from backend.app import app
from backend.archives import connect, cleanup_pending_assets, PENDING_TTL
from backend.test_archives import image_data, payload
from backend.test_support import IsolatedAuthTest, authenticated_client

class IncrementalArchiveTests(IsolatedAuthTest):
    def setUp(self):
        super().setUp()
        self.client=authenticated_client(app)

    def upload(self,raw):
        digest=hashlib.sha256(raw).hexdigest()
        response=self.client.put('/api/archive-assets/'+digest,content=raw,headers={'Content-Type':'image/png'})
        self.assertEqual(response.status_code,200,response.text)
        return response.json()

    def test_references_preserve_history_and_restore_embedded_backups(self):
        data=payload();original=data['project']['products'][0]['imageUrl'];_,raw=image_data()
        ref=self.upload(raw);data['project']['products'][0]['imageUrl']=ref
        data['project']['icons']=[{'id':'icon','name':'標識','width':16,'height':20,'imageUrl':ref}]
        data['project']['backgrounds']=[{'id':'bg','imageUrl':ref}];data['project']['background']=ref
        first=self.client.post('/api/archives/incremental',json=data)
        self.assertEqual(first.status_code,200,first.text)
        self.assertEqual(self.client.post('/api/archives/incremental',json=data).json()['id'],first.json()['id'])
        data['project']['revision']=2;data['project']['nodes'][0]['price']='40'
        self.assertEqual(self.client.post('/api/archives/incremental',json=data).status_code,200)
        url='/api/archives/'+first.json()['id']+'/project'
        full=self.client.get(url).json()
        for result in [full, self.client.get(url+'?refs=1').json()]:
            self.assertEqual(result['version']['contentDigest'], first.json()['contentDigest'])
        restored=full['project']
        self.assertEqual(restored['products'][0]['imageUrl'],original)
        self.assertEqual(restored['icons'][0]['imageUrl'],original)
        self.assertEqual(restored['background'],original)
        self.assertEqual(restored['nodes'][0]['price'],'33')
        db=connect()
        try:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM assets').fetchone()[0],1)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM pending_assets').fetchone()[0],0)
        finally:db.close()

    def test_missing_and_invalid_references_or_inline_data_cannot_commit(self):
        data=payload()
        self.assertEqual(self.client.post('/api/archives/incremental',json=data).status_code,422)
        data['project']['products'][0]['imageUrl']={'assetHash':'0'*64}
        response=self.client.post('/api/archives/incremental',json=data)
        self.assertEqual(response.status_code,409)
        self.assertEqual(response.json()['detail']['code'],'missing_assets')
        self.assertEqual(self.client.get('/api/archives').json(),[])
        with patch('backend.archives.MAX_METADATA',100):
            self.assertEqual(self.client.post('/api/archives/incremental',json=data).status_code,413)

    def test_upload_validation_and_login_are_enforced(self):
        _,raw=image_data();digest=hashlib.sha256(raw).hexdigest()
        anon=TestClient(app)
        self.assertEqual(anon.post('/api/archive-assets/check',json={'hashes':[digest]}).status_code,401)
        self.assertEqual(anon.put('/api/archive-assets/'+digest,content=raw).status_code,401)
        self.assertEqual(self.client.put('/api/archive-assets/'+'0'*64,content=raw,headers={'Content-Type':'image/png'}).status_code,422)
        bad=b'not an image'
        self.assertEqual(self.client.put('/api/archive-assets/'+hashlib.sha256(bad).hexdigest(),content=bad,headers={'Content-Type':'image/png'}).status_code,422)
        for value in [None,{'hashes':['bad']},{'hashes':['0'*64]*201}]:
            self.assertEqual(self.client.post('/api/archive-assets/check',json=value).status_code,422)

    def test_poster_reference_still_checks_exact_dimensions(self):
        data=payload();_,raw=image_data();small=self.upload(raw)
        data['project']['products'][0]['imageUrl']=small;data.update(confirmed=True,poster=small)
        self.assertEqual(self.client.post('/api/archives/incremental',json=data).status_code,422)
        _,poster=image_data((1800,2560));data['poster']=self.upload(poster)
        response=self.client.post('/api/archives/incremental',json=data)
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.client.get('/api/archives/'+response.json()['id']+'/poster').content,poster)

    def test_high_resolution_export_poster_is_accepted_but_other_sizes_are_not(self):
        # 「輸出清晰度」高清 2×：1800×2560 頁面生成 3600×5120 PNG，提交審核時須接受。
        data=payload();_,raw=image_data();data['project']['products'][0]['imageUrl']=self.upload(raw)
        _,poster=image_data((3600,5120));data.update(confirmed=True,poster=self.upload(poster))
        response=self.client.post('/api/archives/incremental',json=data)
        self.assertEqual(response.status_code,200,response.text)
        _,odd=image_data((3000,5120));data['poster']=self.upload(odd);data['project']['revision']=2
        self.assertEqual(self.client.post('/api/archives/incremental',json=data).status_code,422)

    def test_a_poster_over_fifty_megapixels_is_accepted_but_not_as_a_product_image(self):
        # 按大尺寸舊海報／底圖建立的版面：7016×9922 頁面生成的海報 PNG（約 7000 萬像素）須可提交審核。
        data=payload();_,raw=image_data();data['project']['products'][0]['imageUrl']=self.upload(raw)
        data['project']['page']={'width':7016,'height':9922,'unit':'px','dpi':300}
        _,poster=image_data((7016,9922));big=self.upload(poster)
        data.update(confirmed=True,poster=big)
        response=self.client.post('/api/archives/incremental',json=data)
        self.assertEqual(response.status_code,200,response.text)
        data['project']['products'][0]['imageUrl']=big;data['project']['revision']=2;data.update(confirmed=False,poster=None)   # 同一張大圖當商品圖：仍限 5000 萬像素
        refused=self.client.post('/api/archives/incremental',json=data)
        self.assertEqual(refused.status_code,422);self.assertIn('5000 萬像素',refused.json()['detail'])

    def test_a_save_based_on_an_older_version_cannot_overwrite_someone_elses_changes(self):
        data=payload();_,raw=image_data();data['project']['products'][0]['imageUrl']=self.upload(raw);data['latestOnly']=True
        first=self.client.post('/api/archives/incremental',json=data).json()           # 版本 1（兩人都由此開始）
        a=copy.deepcopy(data);a['project']['revision']=2;a['project']['nodes'][0]['price']='40';a['baseDigest']=first['digest']
        saved=self.client.post('/api/archives/incremental',json=a)
        self.assertEqual((saved.status_code,saved.json()['stored']),(200,True))
        b=copy.deepcopy(data);b['project']['revision']=2;b['project']['nodes'][0]['name']='白米';b['baseDigest']=first['digest']
        refused=self.client.post('/api/archives/incremental',json=b)
        self.assertEqual(refused.status_code,409);self.assertEqual(refused.json()['detail']['code'],'conflict')
        latest=self.client.get('/api/archives?campaign_id='+data['campaignId']+'&latest_only=true').json()[0]
        self.assertEqual(latest['digest'],saved.json()['digest'])                         # A 的價錢 40 沒被覆蓋
        c=copy.deepcopy(b);del c['baseDigest']                                            # 沒帶基準、同一修訂、內容不同
        self.assertEqual(self.client.post('/api/archives/incremental',json=c).status_code,409)
        a['project']['revision']=3;a['project']['nodes'][0]['spec']='5kg';a['baseDigest']=saved.json()['digest']
        self.assertEqual(self.client.post('/api/archives/incremental',json=a).status_code,200)   # 同一人連續保存不受影響

    def test_a_save_based_on_the_latest_version_is_not_stale_although_its_revision_number_is_lower(self):
        data=payload();_,raw=image_data();data['project']['products'][0]['imageUrl']=self.upload(raw);data['latestOnly']=True
        first=self.client.post('/api/archives/incremental',json=data).json()
        same=copy.deepcopy(data);same['project']['revision']=9;same['baseDigest']=first['digest']   # 內容未變：只提高記錄的修訂號
        bumped=self.client.post('/api/archives/incremental',json=same).json()
        self.assertEqual((bumped['reason'],bumped['revision']),('unchanged',9))
        reopened=copy.deepcopy(data);reopened['project']['revision']=2;reopened['project']['nodes'][0]['price']='40'
        reopened['baseDigest']=bumped['digest']                       # 重新開啟拿到內容裏的修訂號 1，改了一次＝2
        saved=self.client.post('/api/archives/incremental',json=reopened).json()
        self.assertEqual((saved['stored'],saved['reason'],saved['revision']),(True,'stored',10))   # 不當作過期；修訂號向前
        old=copy.deepcopy(data);old['project']['revision']=3;old['project']['nodes'][0]['name']='白米';old['baseDigest']=first['digest']
        refused=self.client.post('/api/archives/incremental',json=old).json()                     # 基準已過時：不保存
        self.assertEqual((refused['stored'],refused['reason']),(False,'stale'))
        latest=self.client.get('/api/archives?campaign_id='+data['campaignId']+'&latest_only=true').json()[0]
        self.assertEqual(latest['digest'],saved['digest'])

    def test_legacy_assets_are_reused_and_cleanup_only_removes_uncommitted_uploads(self):
        legacy=payload();saved=self.client.post('/api/archives',json=legacy).json()
        _,raw=image_data();digest=hashlib.sha256(raw).hexdigest()
        self.assertEqual(self.client.post('/api/archive-assets/check',json={'hashes':[digest]}).json()['missing'],[])
        legacy['project']['products'][0]['imageUrl']={'assetHash':digest}
        self.assertEqual(self.client.post('/api/archives/incremental',json=legacy).status_code,200)
        _,orphan=image_data(color='blue');orphan_ref=self.upload(orphan)
        db=connect()
        try:
            with db:db.execute('UPDATE pending_assets SET touched=0')
        finally:db.close()
        cleanup_pending_assets()
        checked=self.client.post('/api/archive-assets/check',json={'hashes':[digest,orphan_ref['assetHash']]}).json()
        self.assertEqual(checked['missing'],[orphan_ref['assetHash']])
        self.assertEqual(self.client.get('/api/archives/'+saved['id']+'/project').status_code,200)

    def test_pending_budget_rejects_new_files_without_partial_insert(self):
        _,raw=image_data();digest=hashlib.sha256(raw).hexdigest()
        with patch('backend.archives.PENDING_BUDGET',1):
            response=self.client.put('/api/archive-assets/'+digest,content=raw,headers={'Content-Type':'image/png'})
        self.assertEqual(response.status_code,413)
        self.assertEqual(self.client.post('/api/archive-assets/check',json={'hashes':[digest]}).json()['missing'],[digest])
        self.upload(raw)
        with patch('backend.archives.PENDING_BUDGET',1):
            self.upload(raw)  # idempotent retries do not consume extra capacity
