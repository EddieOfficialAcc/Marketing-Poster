#!/bin/sh
# 部署前檢查：前端語法及單元測試、後端單元測試、瀏覽器端到端測試（本機 Chrome）。全部通過才部署。
# PYTHON：裝有後端依賴的 Python（預設 python3）；SKIP_E2E=1 跳過瀏覽器測試。
set -u
cd "$(dirname "$0")/.."
PYTHON=${PYTHON:-python3}
log=$(mktemp)
trap 'rm -f "$log"' EXIT
step() {   # step 名稱 指令…：只顯示結果摘要；失敗時顯示最後 40 行並停止
  name=$1; shift
  printf '── %s ── ' "$name"
  if "$@" >"$log" 2>&1; then grep -E '^# (pass|fail)|^Ran|^OK' "$log" | tr '\n' ' '; echo '✓'
  else echo '✗'; tail -40 "$log"; exit 1; fi
}
step 前端語法 npm run -s check
step 前端測試 npm test
step 後端測試 "$PYTHON" -m unittest $(ls backend/test_*.py | sed 's#/#.#; s#\.py$##')
[ "${SKIP_E2E:-}" = 1 ] || step 瀏覽器端到端 env PYTHON="$PYTHON" npm run -s e2e
echo '全部通過'
python3 scripts/version.py
