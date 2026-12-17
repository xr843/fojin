#!/usr/bin/env bash
# /assets/ 里的脚本和样式压缩版发得对不对。这里写错一处（编码、类型）浏览器就会拒收所有脚本，
# 整站打不开，所以逐个文件、经两层 nginx 转发，核对编码、类型和解压后的内容。CI 在 vite build 之后跑。
#
# 用法：cd frontend && npm run build && node scripts/precompress.mjs dist && bash scripts/nginx-assets-check.sh
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/nginx-local.sh

node scripts/check-assets.mjs "http://127.0.0.1:$HOST_PORT" dist
