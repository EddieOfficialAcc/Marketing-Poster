from fastapi.testclient import TestClient

from backend.app import app
from backend import diagnostics
from backend.test_support import IsolatedAuthTest, authenticated_client
from backend.test_workflow import login


class DiagnosticsTests(IsolatedAuthTest):
    def test_health_reports_the_backend_version(self):
        version = TestClient(app).get('/api/health').json()['version']
        self.assertEqual(version, diagnostics.backend_version())
        self.assertRegex(version, r'^[0-9a-f]{10}$')

    def test_page_errors_are_recorded_and_only_admins_read_them(self):
        buyer, _ = login('buyer')
        self.assertEqual(TestClient(app).post('/api/client-errors', json={'message': 'x'}).status_code, 401)   # 須登入
        saved = buyer.post('/api/client-errors', json={'kind': 'crash', 'message': '上次頁面沒有正常關閉', 'detail': '{"heapMB":3900}',
                                                       'page': '/#edit=abc', 'version': 'abc123'})
        self.assertEqual(saved.json(), {'ok': True})
        self.assertEqual(buyer.get('/api/client-errors').status_code, 403)
        [row] = authenticated_client(app).get('/api/client-errors').json()
        self.assertEqual((row['username'], row['kind'], row['page'], row['web_version']), ('buyer', 'crash', '/#edit=abc', 'abc123'))
        for _ in range(diagnostics.PER_MINUTE + 5):                  # 頁面錯誤迴圈不可塞滿記錄
            buyer.post('/api/client-errors', json={'message': 'loop'})
        self.assertLessEqual(len(authenticated_client(app).get('/api/client-errors').json()), diagnostics.PER_MINUTE)


class FreshInstallTests(IsolatedAuthTest):
    def test_the_processing_list_works_on_a_brand_new_database(self):
        buyer, _ = login('buyer')
        self.assertEqual(buyer.get('/api/activities/processing').status_code, 200)   # 未建立任何活動前不可回 500
