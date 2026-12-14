#!/bin/sh
# Run from the checkout on the Compose host. Only replace the web service.
set -eu
cd "$(dirname "$0")/.."
case "${1:-}" in
  --check) ;;
  --deploy) docker compose up -d --build --no-deps --wait web ;;
  *) echo "Usage: sh scripts/update-web.sh --check | --deploy" >&2; exit 2 ;;
esac
files="src/app.js src/fabric-editor.js src/archive.js src/model.js src/editor-history.js src/poster-auto-ui.js src/poster-reuse-ui.js"
if command -v sha256sum >/dev/null 2>&1; then
  expected=$(sha256sum $files)
else
  expected=$(shasum -a 256 $files)
fi
printf '%s\n' "$expected" | docker compose exec -T web sh -ec 'cd /usr/share/nginx/html && sha256sum -c -'
echo '前端檔案核對成功。請先保存修改，再重新載入海報編輯器。'
