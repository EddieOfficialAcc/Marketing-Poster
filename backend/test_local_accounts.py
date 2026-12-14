"""Local test accounts sign in with their role, without the intranet."""
from fastapi.testclient import TestClient

from backend.app import app
from backend import local_accounts
from backend.test_support import IsolatedAuthTest
from backend.test_workflow import SHEET


class LocalAccountTests(IsolatedAuthTest):
    def login(self, username, password):
        client = TestClient(app)
        return client, client.post('/api/auth/login', json={'username': username, 'password': password})

    def test_marketing_and_purchaser_accounts_follow_the_workflow_roles(self):
        mkt = local_accounts.add('test_marketing', 'marketing', '測試市場部')
        pur = local_accounts.add('test_purchaser', 'purchaser', '測試採購', 'secret-123')
        self.assertEqual(pur, 'secret-123')
        buyer, response = self.login('test_purchaser', 'secret-123')
        self.assertEqual((response.status_code, response.json()['roles'], response.json()['name']), (200, ['purchaser'], '測試採購'))
        designer, response = self.login('test_marketing', mkt)
        self.assertEqual(response.json()['roles'], ['marketing'])
        cid = buyer.post('/api/workflow?filename=s.csv', content=SHEET).json()['campaign_id']
        self.assertEqual(designer.post(f'/api/workflow/{cid}/action', json={'action': 'claim'}).json()['status'], 'in_design')
        self.assertEqual(buyer.post(f'/api/workflow/{cid}/action', json={'action': 'claim'}).status_code, 403)
        # known before/after login, so it can be picked as an assignee
        self.assertIn('test_marketing', [u['username'] for u in designer.get('/api/auth/users').json()])

    def test_wrong_password_and_removed_accounts_are_refused(self):
        password = local_accounts.add('test_marketing', 'marketing', '測試市場部')
        self.assertEqual(self.login('test_marketing', 'wrong')[1].status_code, 401)
        client, _ = self.login('test_marketing', password)
        self.assertTrue(local_accounts.remove('test_marketing'))
        self.assertEqual(client.get('/api/auth/me').status_code, 401)         # open session ends too
        self.assertEqual(self.login('test_marketing', password)[1].status_code, 401)
        with self.assertRaises(SystemExit):
            local_accounts.add('x', 'boss', 'x')
