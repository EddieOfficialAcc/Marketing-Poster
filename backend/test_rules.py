import unittest

from backend.rules import code_key, code_keys, same_code


class RuleTests(unittest.TestCase):
    def test_codes_compare_without_case_or_spaces_everywhere(self):
        self.assertEqual(code_key(' abc '), 'abc')
        self.assertTrue(same_code('abc', 'ABC'))
        self.assertFalse(same_code('', ''))                          # 空白不算同一件
        self.assertEqual(code_keys(['R1', ' r1', None, '']), {'r1'})


class FlowTableTests(unittest.TestCase):
    def test_the_flow_document_lists_every_action_of_the_flow_table(self):
        from pathlib import Path
        from backend import workflow
        doc = (Path(__file__).resolve().parent.parent / 'docs' / '流程說明.md').read_text()
        for action, rule in workflow.ACTION_RULES.items():
            row = next((line for line in doc.splitlines() if line.startswith(f'| `{action}` |')), None)
            self.assertIsNotNone(row, f'流程說明缺少操作 {action}')
            for status in rule.statuses:
                self.assertIn(workflow.STATUS_NAMES[status], row, f'{action} 的狀態與流程說明不一致')
        for action in workflow.RETIRED_ACTIONS:
            self.assertNotIn(action, workflow.ACTION_RULES)
