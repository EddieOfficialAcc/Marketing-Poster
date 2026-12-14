"""AI 校對結果的處理（不需 numpy，可在任何環境執行）。"""
import base64
import io
import unittest
from unittest.mock import patch

from PIL import Image

from backend import poster_auto, vision_llm


def payload(cells=2):
    out = io.BytesIO(); Image.new('RGB', (200, 300), 'white').save(out, 'PNG')
    image = 'data:image/png;base64,' + base64.b64encode(out.getvalue()).decode()
    return {'image': image, 'slots': [{'id': i, 'box': [0, .1 * i, .5, .1], 'expected': {'name': f'商品{i}', 'brand': 'CIRIO', 'origin': '意大利'}}
                                      for i in range(1, cells + 1)]}


class ReviewResultTests(unittest.TestCase):
    def review(self, answer):
        seen = {}
        def ask(prompt, parts):
            seen['prompt'] = prompt
            return answer
        with patch.object(vision_llm, 'configured', return_value=True), patch.object(vision_llm, 'ask_json', side_effect=ask), \
                patch.object(vision_llm, 'settings', return_value={'deployment': 'test'}):
            return poster_auto.review_poster(payload()), seen['prompt']

    def test_cells_the_model_did_not_answer_are_not_passed(self):
        result, _ = self.review({'slots': [{'id': 1, 'ok': True, 'issues': []}]})
        self.assertEqual([(s['id'], s['ok']) for s in result['slots']], [(1, True), (2, False)])
        self.assertIn('人手核對', result['slots'][1]['issues'][0])
        empty, _ = self.review({})
        self.assertEqual([s['ok'] for s in empty['slots']], [False, False])

    def test_only_an_explicit_true_passes(self):
        result, prompt = self.review({'slots': [{'id': 1, 'ok': 'false', 'issues': []}, {'id': 2, 'ok': 'true', 'issues': []}]})
        self.assertEqual([s['ok'] for s in result['slots']], [False, True])
        self.assertIn('CIRIO', prompt); self.assertIn('意大利', prompt)          # 品牌、產地交給 AI 核對
