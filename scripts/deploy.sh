#!/bin/sh
# 在伺服器上部署：scripts/deploy.sh staging（測試環境，6696）或 scripts/deploy.sh production（正式環境，6695）。
# 測試環境：獨立的 Docker 項目及資料卷（不影響正式資料）、不發電郵（不會通知真實同事）。
# 部署後核對伺服器回報的版本號與此目錄的程式相同。
set -eu
cd "$(dirname "$0")/.."
case "${1:-}" in
  staging)
    project=marketing-poster-staging
    export POSTER_PORT=6696 SMTP_HOST= POSTER_BASE_URL="${POSTER_STAGING_URL:-}"
    ;;
  production)
    project=marketing-poster
    export POSTER_PORT=6695
    printf '部署到正式環境（6695）？請先在測試環境（6696）核對。輸入 yes 繼續：'
    read -r answer
    [ "$answer" = yes ] || { echo '已取消'; exit 1; }
    ;;
  *)
    echo '用法：scripts/deploy.sh staging|production'
    exit 2
    ;;
esac
docker compose -p "$project" up -d --build
echo "等待服務啟動（port $POSTER_PORT）…"
i=0
until curl -fs "http://127.0.0.1:$POSTER_PORT/api/health" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -lt 60 ] || { echo '服務 2 分鐘內沒有啟動，請查看：docker compose -p '"$project"' logs --tail=100'; exit 1; }
  sleep 2
done
python3 scripts/version.py "http://127.0.0.1:$POSTER_PORT"
