import re
import unittest
from pathlib import Path

from backend import origin_flags, workflow


class OriginFlagTests(unittest.TestCase):
    def test_the_server_flag_table_is_the_same_as_the_page(self):
        js = (Path(__file__).resolve().parent.parent / 'src' / 'origin-flag.js').read_text(encoding='utf-8')
        flags = re.findall(r"\['([a-z]{2})','([^']+)'\]", js[js.index('export const FLAGS'):js.index('const ALIASES')])
        body = js[js.index('const ALIASES={') + len('const ALIASES={'):js.index('};', js.index('const ALIASES={'))]
        aliases = {(m.group(1) or m.group(2)): m.group(3) for m in re.finditer(r"(?:'([^']+)'|([^\s:,'{}]+)):'([a-z]{2})'", body)}
        self.assertEqual([tuple(f) for f in flags], [tuple(f) for f in origin_flags.FLAGS])
        self.assertEqual(aliases, origin_flags.ALIASES)

    def test_the_same_country_written_differently_matches(self):
        france = {'origin': 'fr', 'originName': '法國'}
        for text in ('法國', '法国', 'France', 'fr'):
            self.assertTrue(workflow.origin_matches(france, text), text)
        italy = {'origin': 'it', 'originName': '意大利'}
        self.assertTrue(workflow.origin_matches(italy, '義大利'))
        self.assertTrue(workflow.origin_matches({'originSuggested': 'id', 'originSuggestedName': '印尼'}, 'Indonesia'))   # 非酒類只記下建議產地
        self.assertTrue(workflow.origin_matches({'origin': 'au', 'originName': '澳洲'}, '澳大利亚'))
        self.assertFalse(workflow.origin_matches(france, '意大利'))
        self.assertFalse(workflow.origin_matches({}, '法國'))
