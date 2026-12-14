"""本機程式的版本號，及與伺服器比對（部署後確認伺服器跑的是哪一版）。

  python3 scripts/version.py                               # 本機版本
  python3 scripts/version.py http://192.168.101.249:6695   # 與伺服器比對

計法與 Dockerfile（前端 version.json）及 backend/diagnostics.py（後端 /api/health）相同。"""
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def web_version(root=ROOT):
    names = ['index.html', 'login.html', 'workflow.html', 'styles.css'] + [
        str(p.relative_to(root)) for p in (root / 'src').rglob('*') if p.is_file()]
    digest = hashlib.sha1()
    for name in sorted(names, key=lambda n: n.encode()):
        digest.update(name.encode() + b'\0' + (root / name).read_bytes())
    return digest.hexdigest()[:10]


def backend_version(root=ROOT):
    """與 backend/diagnostics.backend_version 相同（不匯入後端，伺服器主機的 Python 不用安裝 FastAPI）。"""
    files = sorted(p for p in (root / 'backend').glob('*.py')
                   if not p.name.startswith(('test_', 'zz_')) and p.name != '__init__.py')
    digest = hashlib.sha1()
    for path in files:
        digest.update(path.name.encode() + b'\0' + path.read_bytes())
    return digest.hexdigest()[:10]


def server_versions(base):
    get = lambda path: json.load(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(base.rstrip('/') + path, timeout=10))
    web = get('/version.json').get('web')
    backend = get('/api/health').get('version')
    return {'web': web, 'backend': backend}


if __name__ == '__main__':
    local = {'web': web_version(), 'backend': backend_version()}
    if len(sys.argv) < 2:
        print(json.dumps(local))
        sys.exit(0)
    try:
        remote = server_versions(sys.argv[1])
    except Exception as exc:
        print(f'無法讀取伺服器版本：{exc}（伺服器可能仍是未加入版本號的舊版）')
        sys.exit(2)
    for key in ('web', 'backend'):
        state = '相同' if local[key] == remote[key] else '不同'
        print(f"{'前端' if key == 'web' else '後端'}：本機 {local[key]}，伺服器 {remote[key]}（{state}）")
    sys.exit(0 if local == remote else 1)
