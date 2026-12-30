#!/usr/bin/env bash
# 本地验收：用真实 frontend/nginx.conf + dist/ 起一个非 root 的 nginx，按 ?lang= 抓各类 shell。
#
# 用法：cd frontend && npm run build && bash scripts/nginx-lang-check.sh
# 需要本机有 nginx 可执行文件（不需要 root、不需要 docker）。CI 在 vite build 之后也跑。见
# docs/superpowers/specs/2026-10-11-i18n-seo-design.md。
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/nginx-local.sh

fail=0
check() { # path expected-substring
  local body
  body=$(curl -s "http://127.0.0.1:$PORT$1")
  if grep -qF -- "$2" <<<"$body"; then echo "ok   $1  ⊃ $2"; else echo "FAIL $1  ⊅ $2"; fail=1; fi
}
code() { # path expected-status
  local got
  got=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT$1")
  if [ "$got" = "$2" ]; then echo "ok   $1  → $2"; else echo "FAIL $1  → $got (want $2)"; fail=1; fi
}

check "/"                                '<html lang="zh-Hans">'
check "/"                                'hreflang="zh-Hant" href="https://fojin.app/?lang=zh-Hant"'
check "/?lang=zh-Hant"                   '<html lang="zh-Hant">'
check "/?lang=en"                        '<link rel="canonical" href="https://fojin.app/?lang=en"'
check "/chat"                            '<link rel="canonical" href="https://fojin.app/chat"'
check "/chat?lang=en"                    '<html lang="en">'
check "/chat?lang=xyz"                   '<html lang="zh-Hans">'
check "/search?lang=zh-Hant"             '<html lang="zh-Hant">'
check "/sutras/heart-sutra?lang=zh-Hant" '<link rel="canonical" href="https://fojin.app/sutras/heart-sutra?lang=zh-Hant"'
check "/collections/huayan"              '<link rel="canonical" href="https://fojin.app/collections/huayan"'
check "/collections/huayan?lang=en"      'Avatamsaka'
check "/cross-canon?lang=en"             '<html lang="en">'
check "/map?lang=en"                     '<html lang="en">'
check "/verify?lang=zh-Hant"             '<link rel="canonical" href="https://fojin.app/verify?lang=zh-Hant"'
check "/verify?q=x"                      '<html lang="zh-Hans">'
check "/map"                             '<html lang="zh-Hans">'
check "/transparency?lang=en"            '<link rel="canonical" href="https://fojin.app/transparency?lang=en"'
code  "/chat"                            200
code  "/cross-canon"                     200
code  "/transparency"                    200
check "/privacy?lang=en"                 '<link rel="canonical" href="https://fojin.app/privacy?lang=en"'
code  "/privacy"                         200
code  "/collections/huayan"              200
code  "/CROSS-CANON"                     301
code  "/_home/index.html"                404
nocache() { # path — the SPA/home shells reference hashed bundles and must never be cached
  if curl -sI "http://127.0.0.1:$PORT$1" | grep -qi '^cache-control: no-cache'; then echo "ok   $1  no-cache"; else echo "FAIL $1  missing no-cache"; fail=1; fi
}
nocache "/"
nocache "/?lang=en"
nocache "/map"
nocache "/map?lang=zh-Hant"
nocache "/chat?lang=en"
nocache "/sutras/heart-sutra"
nocache "/collections/huayan"
nocache "/collections/no-such-series"
nocache "/cross-canon?lang=zh-Hant"
nocache "/verify?lang=en"
nocache "/transparency"
nocache "/privacy"
redirect() { # path expected-Location
  local got
  got=$(curl -sI "http://127.0.0.1:$PORT$1" | tr -d '\r' | awk 'tolower($1)=="location:"{print $2}')
  if [ "$got" = "$2" ]; then echo "ok   $1  ↦ $2"; else echo "FAIL $1  ↦ $got (want $2)"; fail=1; fi
}
redirect "/CROSS-canon?lang=en"          "/cross-canon?lang=en"
redirect "/CHAT"                         "/chat"
redirect "/Verify?q=x"                   "/verify?q=x"
redirect "/Transparency"                 "/transparency"
redirect "/Privacy"                      "/privacy"
# /topics 已并入 /collections：所有旧形态一跳到位、查询串跟过去、目标不再跳。
redirect "/topics"                       "/collections"
redirect "/Topics"                       "/collections"
redirect "/TOPICS/"                      "/collections"
redirect "/topics/"                      "/collections"
redirect "/topics?lang=en"               "/collections?lang=en"
redirect "/topics/index.en.html"         "/collections"
code  "/topics"                          301
code  "/collections?lang=en"             200
code  "/collections/no-such-series"      200
code  "/assets/does-not-exist.js"        404  # unchanged from master: a missing bundle must not get an HTML shell
robots_hdr() { # path expected-X-Robots-Tag ("" = header must be absent)
  local got
  got=$(curl -sI "http://127.0.0.1:$PORT$1" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-robots-tag"{print $2}')
  if [ "$got" = "$2" ]; then echo "ok   $1  X-Robots-Tag='$2'"; else echo "FAIL $1  X-Robots-Tag='$got' (want '$2')"; fail=1; fi
}
robots_hdr "/verify"                     ""
robots_hdr "/verify?lang=en"             ""
robots_hdr "/verify?q=x"                 "noindex, follow"
nocache "/verify?q=x"
exit $fail
