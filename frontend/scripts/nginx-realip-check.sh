#!/usr/bin/env bash
# 典籍页 / 辞典页等由前端 nginx 转给后端的页面，后端必须看到真实访客 IP（X-Forwarded-For 最后一项）。
# 2026-12-19：以前看到的全是宿主机网关 10.255.1.1，所有访客与爬虫共用一份「每分钟 200 次」的限额，
# 约三成网页请求被 429。用法（frontend/ 下，需先 npm run build，本机有 nginx）：bash scripts/nginx-realip-check.sh
set -euo pipefail
cd "$(dirname "$0")/.."
BACKEND_PORT=${BACKEND_PORT:-18082}
python3 - "$BACKEND_PORT" <<'PY' &
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = (self.headers.get("X-Forwarded-For") or "").encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
ECHO_PID=$!
source scripts/nginx-local.sh
trap 'kill $ECHO_PID 2>/dev/null || true; nginx -p "$WORK" -c "$WORK/nginx.conf" -s stop 2>/dev/null || true; rm -rf "$WORK"' EXIT
sed -i -e "s#http://backend:8000#http://127.0.0.1:$BACKEND_PORT#" "$WORK/site.conf"
nginx -p "$WORK" -c "$WORK/nginx.conf" -s reload; sleep 1
fail=0
check() { # 说明 · 路径 · 上一层带来的 X-Forwarded-For · 期望后端取到的 IP
  got=$(curl -s -H "X-Forwarded-For: $3" "http://127.0.0.1:$PORT$2" | tr -d ' ' | awk -F, '{print $NF}')
  if [ "$got" = "$4" ]; then echo "✓ $1"; else echo "✗ $1：后端取到 $got，应为 $4"; fail=1; fi
}
for p in "/texts/7/read?juan=1" "/dict/x" "/persons/1" "/sitemap.xml"; do check "$p 传真实访客 IP" "$p" "203.0.113.9" "203.0.113.9"; done
check "访客自己伪造的 X-Forwarded-For 不算数" "/dict/x" "1.2.3.4, 203.0.113.9" "203.0.113.9"
exit $fail
