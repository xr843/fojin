# 供 nginx-lang-check.sh、nginx-assets-check.sh 引用（source），不单独运行。
#
# 用真实的 frontend/nginx.conf + dist/ 起一个非 root 的 nginx（$PORT），外面再套一层与生产宿主机
# 相同的转发（$HOST_PORT：HTTP/1.0 转发 + 默认 1 级 gzip，对应 deploy/host-nginx/fojin.conf 的
# `location /` 与 gzip 段）。脚本退出时自动停掉并清理。不需要 root、不需要 docker。
FRONTEND=$PWD
PORT=${PORT:-18080}
HOST_PORT=${HOST_PORT:-18081}
WORK=$(mktemp -d)
trap 'nginx -p "$WORK" -c "$WORK/nginx.conf" -s stop 2>/dev/null || true; rm -rf "$WORK"' EXIT

[ -f dist/index.html ] || { echo "dist/ 不存在，先 npm run build"; exit 2; }

# 生产里这份 conf 是 conf.d/default.conf（http 上下文）；这里包一层 http{}，
# 并把端口、security-headers 的绝对路径换成本地的。
sed -e "s#listen 80;#listen $PORT;#" \
    -e "s#/etc/nginx/security-headers.conf#$FRONTEND/security-headers.conf#g" \
    -e "s#/etc/nginx/html-no-cache.conf#$WORK/html-no-cache.conf#g" \
    -e "s#root /usr/share/nginx/html;#root $FRONTEND/dist;#" \
    nginx.conf > "$WORK/site.conf"
sed -e "s#/etc/nginx/security-headers.conf#$FRONTEND/security-headers.conf#g" html-no-cache.conf > "$WORK/html-no-cache.conf"
mkdir -p "$WORK/logs"
cat > "$WORK/nginx.conf" <<CONF
pid $WORK/nginx.pid;
error_log $WORK/logs/error.log;
events {}
http {
  include /etc/nginx/mime.types;
  access_log off;
  client_body_temp_path $WORK/body;
  proxy_temp_path $WORK/proxy;
  fastcgi_temp_path $WORK/fastcgi;
  uwsgi_temp_path $WORK/uwsgi;
  scgi_temp_path $WORK/scgi;
  include $WORK/site.conf;
  server {
    listen $HOST_PORT;
    location / {
      proxy_pass http://127.0.0.1:$PORT;
      proxy_set_header Host \$host;
    }
    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml text/javascript image/svg+xml;
    gzip_min_length 1000;
  }
}
CONF
nginx -p "$WORK" -c "$WORK/nginx.conf" -t
nginx -p "$WORK" -c "$WORK/nginx.conf"
